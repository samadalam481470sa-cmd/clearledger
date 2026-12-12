import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// Test-only preload for the actual offline CLI. Observe completed public reads,
// then hold the second public payment lookup while independent WAL writers commit.
const nativePrepare = DatabaseSync.prototype.prepare;
const nativeExec = DatabaseSync.prototype.exec;
const nativeLocation = DatabaseSync.prototype.location;
const canonicalKey = /^0x[0-9a-f]{40}:0x[0-9a-f]{64}(?![\s\S])/;
const sqlText = sql => typeof sql === 'string' ? sql.replace(/\s+/g, ' ').trim() : '';
const paymentSql = 'SELECT id,CASE WHEN length(payload)<=4096 THEN payload ELSE NULL END AS payload, status,tx_hash,block_number,block_hash FROM payments WHERE id=? LIMIT 2';
const journalSql = 'SELECT payment_id,token,debit_account,credit_account,amount,tx_hash,block_number,block_hash FROM journals WHERE payment_id=? LIMIT 2';
const identitySql = 'SELECT * FROM observed_events WHERE payer=? AND payment_id=? LIMIT 2';
const checkpointSql = 'SELECT * FROM observation_checkpoint LIMIT 2';
function invariant(value) { if (!value) throw new Error('Comparison read gate invariant failed'); }
function samePath(left, right) {
  const a = resolve(left), b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function regular(path, maxBytes) {
  const stat = lstatSync(path);
  invariant(stat.isFile() && !stat.isSymbolicLink() && samePath(realpathSync(path), path) &&
    (maxBytes === undefined || stat.size <= maxBytes));
}

let directory, target, financialPath, observationPath, readyPath, temporaryPath, releasePath;
try {
  invariant(typeof process.env.COMPARISON_READ_GATE_DIRECTORY === 'string' && isAbsolute(process.env.COMPARISON_READ_GATE_DIRECTORY));
  directory = resolve(process.env.COMPARISON_READ_GATE_DIRECTORY);
  const workRoot = realpathSync(fileURLToPath(new URL('../../../../work/', import.meta.url)));
  invariant(samePath(dirname(directory), workRoot) && basename(directory).startsWith('observation-comparison-'));
  invariant(lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink() && samePath(realpathSync(directory), directory));
  financialPath = join(directory, 'financial.sqlite'); observationPath = join(directory, 'observations.sqlite');
  regular(financialPath); regular(observationPath); invariant(!samePath(financialPath, observationPath));
  const targetPath = join(directory, 'batch-read-gate-target.json');
  readyPath = join(directory, 'batch-read-gate-ready.json'); releasePath = join(directory, 'batch-read-gate-release.json');
  temporaryPath = join(directory, `batch-read-gate-ready.json.${process.pid}.tmp`);
  regular(targetPath, 1024); target = JSON.parse(readFileSync(targetPath, 'utf8'));
  invariant(target && typeof target === 'object' && !Array.isArray(target) &&
    Object.keys(target).sort().join(',') === 'firstRecordId,mode,secondRecordId,version' && target.version === 1 &&
    (target.mode === 'retain' || target.mode === 'renew') && typeof target.firstRecordId === 'string' &&
    typeof target.secondRecordId === 'string' && canonicalKey.test(target.firstRecordId) && canonicalKey.test(target.secondRecordId) &&
    target.firstRecordId !== target.secondRecordId && !existsSync(readyPath) && !existsSync(temporaryPath) && !existsSync(releasePath));
} catch { throw new Error('Comparison read gate configuration is invalid'); }

let financial, observations, firstFinancial, firstJournal, firstObservation, checkpoint, gated = false;
function belongs(connection, path) {
  const location = Reflect.apply(nativeLocation, connection, ['main']);
  return typeof location === 'string' && samePath(location, path);
}
function holdSecondRead(connection) {
  invariant(!gated && financial === connection && financial !== observations && firstFinancial && firstJournal &&
    firstObservation && checkpoint && belongs(financial, financialPath) && belongs(observations, observationPath) &&
    financial.isTransaction === true && observations.isTransaction === true);
  gated = true;
  const witness = { version: 1, pid: process.pid, mode: target.mode, boundary: 'before-second-public-payment-row',
    firstFinancial, firstJournal, firstObservation, checkpoint,
    secondRecordRead: false, transactions: { financial: true, observations: true } };
  writeFileSync(temporaryPath, JSON.stringify(witness), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporaryPath, readyPath);
  const parked = new Int32Array(new SharedArrayBuffer(4)), deadline = performance.now() + 30000;
  while (!existsSync(releasePath)) {
    invariant(performance.now() < deadline);
    Atomics.wait(parked, 0, 0, 20);
  }
  regular(releasePath, 128);
  const release = JSON.parse(readFileSync(releasePath, 'utf8'));
  invariant(release && typeof release === 'object' && !Array.isArray(release) &&
    Object.keys(release).join(',') === 'pid' && release.pid === process.pid);
  if (target.mode === 'renew') {
    // Deliberate test-only regression: retain report one but renew BOTH snapshots
    // before report two. The production comparator/report implementation is intact.
    Reflect.apply(nativeExec, financial, ['COMMIT']); Reflect.apply(nativeExec, observations, ['COMMIT']);
    Reflect.apply(nativeExec, financial, ['BEGIN']); Reflect.apply(nativeExec, observations, ['BEGIN']);
  }
}

DatabaseSync.prototype.prepare = function (sql, ...args) {
  const statement = Reflect.apply(nativePrepare, this, [sql, ...args]), text = sqlText(sql), connection = this;
  if (![paymentSql, journalSql, identitySql, checkpointSql].includes(text)) return statement;
  const nativeAll = statement.all;
  statement.all = function (...values) {
    if (text === paymentSql && values[0] === target.secondRecordId && belongs(connection, financialPath)) holdSecondRead(connection);
    const rows = Reflect.apply(nativeAll, this, values);
    // Only completed production reads establish these witnesses; no preload SQL
    // reads or second-record data are used to establish/pin either snapshot.
    if (text === paymentSql && values[0] === target.firstRecordId && belongs(connection, financialPath)) {
      invariant(rows.length === 1 && rows[0].id === target.firstRecordId && rows[0].status === 'settled');
      financial = connection; firstFinancial = { recordId: rows[0].id, status: rows[0].status };
    }
    if (text === journalSql && values[0] === target.firstRecordId && belongs(connection, financialPath)) {
      invariant(rows.length === 1 && rows[0].payment_id === target.firstRecordId);
      firstJournal = { recordId: rows[0].payment_id };
    }
    if (!gated && text === checkpointSql && belongs(connection, observationPath)) {
      invariant(rows.length === 1 && rows[0].number === 5n && typeof rows[0].hash === 'string');
      checkpoint = { number: Number(rows[0].number), hash: rows[0].hash };
    }
    if (text === identitySql && values[0] + ':' + values[1] === target.firstRecordId && belongs(connection, observationPath)) {
      invariant(rows.length === 1 && rows[0].payer + ':' + rows[0].payment_id === target.firstRecordId &&
        rows[0].block_number === 5n && rows[0].block_hash === checkpoint?.hash);
      observations = connection; firstObservation = { recordId: values[0] + ':' + values[1],
        blockNumber: Number(rows[0].block_number), blockHash: rows[0].block_hash };
    }
    return rows;
  };
  return statement;
};
