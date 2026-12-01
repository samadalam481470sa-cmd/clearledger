import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Test-only --import preload. Its parent owns this database directory and kills
// the process after observing the checkpoint; there is deliberately no release
// message, timer, RPC dependency, or production switch.
const finalizeSql = "UPDATE payments SET status='settled',block_number=?,block_hash=?,error=NULL,updated_at=? WHERE id=?";
const nativePrepare = DatabaseSync.prototype.prepare;
const nativeExec = DatabaseSync.prototype.exec;
const finalizing = new WeakSet();
const keyPattern = /^0x[0-9a-f]{40}:0x[0-9a-f]{64}(?![\s\S])/;
const hashPattern = /^0x[0-9a-fA-F]{64}(?![\s\S])/;
const addressPattern = /^0x[0-9a-fA-F]{40}(?![\s\S])/;

function invariant(condition) {
  if (!condition) throw new Error('Finalization commit gate invariant failed');
}

function samePath(left, right) {
  const a = resolve(left), b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

let dbPath, paymentId, checkpointPath, temporaryPath;
try {
  invariant(typeof process.env.DB_PATH === 'string' && isAbsolute(process.env.DB_PATH));
  dbPath = resolve(process.env.DB_PATH);
  const directory = dirname(dbPath);
  // Fixed sibling paths and a canonical, non-symlink directory keep every write
  // within the parent's private test directory.
  invariant(lstatSync(directory).isDirectory() && samePath(realpathSync(directory), directory));
  if (existsSync(dbPath)) invariant(lstatSync(dbPath).isFile() &&
    !lstatSync(dbPath).isSymbolicLink() && samePath(realpathSync(dbPath), dbPath));
  const targetPath = join(directory, 'finalize-gate-target.json');
  checkpointPath = join(directory, 'finalize-gate-checkpoint.json');
  temporaryPath = join(directory, `finalize-gate-checkpoint.json.${process.pid}.tmp`);
  invariant([targetPath, checkpointPath, temporaryPath].every(path =>
    samePath(dirname(path), directory) && !samePath(path, dbPath)));
  const targetStat = lstatSync(targetPath);
  invariant(targetStat.isFile() && !targetStat.isSymbolicLink() && targetStat.size <= 1024);
  const target = JSON.parse(readFileSync(targetPath, 'utf8'));
  invariant(target !== null && typeof target === 'object' && !Array.isArray(target) &&
    Object.keys(target).length === 1 && Object.hasOwn(target, 'paymentId') &&
    typeof target.paymentId === 'string' && keyPattern.test(target.paymentId));
  paymentId = target.paymentId;
  invariant(!existsSync(checkpointPath) && !existsSync(temporaryPath));
} catch {
  throw new Error('Finalization commit gate configuration is invalid');
}

function query(connection, sql) {
  return Reflect.apply(nativePrepare, connection, [sql]);
}

function postingAddress(value) {
  return typeof value === 'string' && addressPattern.test(value) && !/^0x0{40}$/.test(value);
}

function beforeCommit(connection) {
  const database = query(connection, 'PRAGMA database_list').all().find(row => row.name === 'main');
  // Only the configured file may produce this test's witness.
  if (!database || typeof database.file !== 'string' || !samePath(database.file, dbPath)) return;
  const payment = query(connection,
    'SELECT id,status,tx_hash,block_number,block_hash,error FROM payments WHERE id=?').get(paymentId);
  // A prior, unrelated finalization must complete normally, including when the
  // configured target has not been accepted yet.
  if (!payment || payment.status !== 'settled') return;

  invariant(connection.isTransaction === true);
  invariant(payment.id === paymentId && payment.error === null &&
    typeof payment.tx_hash === 'string' && hashPattern.test(payment.tx_hash) &&
    Number.isSafeInteger(payment.block_number) && payment.block_number >= 0 &&
    typeof payment.block_hash === 'string' && hashPattern.test(payment.block_hash));

  const journals = query(connection,
    'SELECT payment_id,token,debit_account,credit_account,amount,tx_hash,block_number,block_hash FROM journals WHERE payment_id=?')
    .all(paymentId);
  invariant(journals.length === 1);
  const journal = journals[0];
  invariant(journal.payment_id === paymentId && journal.tx_hash === payment.tx_hash &&
    journal.block_number === payment.block_number && journal.block_hash === payment.block_hash &&
    postingAddress(journal.token) && postingAddress(journal.debit_account) && postingAddress(journal.credit_account) &&
    journal.debit_account.toLowerCase() !== journal.credit_account.toLowerCase() &&
    typeof journal.amount === 'string' && /^[1-9][0-9]{0,77}(?![\s\S])/.test(journal.amount) &&
    BigInt(journal.amount) < 2n ** 256n);

  const counts = query(connection, `SELECT
    (SELECT COUNT(*) FROM journals) AS journals,
    (SELECT COUNT(*) FROM audit) AS audit,
    (SELECT COUNT(*) FROM audit WHERE payment_id=? AND action='settled') AS targetSettledAudits,
    (SELECT COUNT(*) FROM audit WHERE payment_id=? AND action='accepted') AS targetAcceptedAudits,
    (SELECT COUNT(*) FROM audit WHERE payment_id=? AND action='broadcast-prepared') AS targetPreparedAudits,
    (SELECT COUNT(*) FROM audit WHERE payment_id=?) AS targetAudits`)
    .get(paymentId, paymentId, paymentId, paymentId);
  invariant(counts.journals === 2 && counts.audit === 6 && counts.targetSettledAudits === 1 &&
    counts.targetAcceptedAudits === 1 && counts.targetPreparedAudits === 1 && counts.targetAudits === 3);

  // Construct the public witness explicitly: never serialize a source row with
  // private transaction, signature, payload, fingerprint, or key columns.
  const witness = {
    pid: process.pid,
    boundary: 'before-finalization-commit',
    transactionOpen: true,
    payment: { id: payment.id, status: payment.status, tx_hash: payment.tx_hash,
      block_number: payment.block_number, block_hash: payment.block_hash, error: payment.error },
    journal: { payment_id: journal.payment_id, token: journal.token, debit_account: journal.debit_account,
      credit_account: journal.credit_account, amount: journal.amount, tx_hash: journal.tx_hash,
      block_number: journal.block_number, block_hash: journal.block_hash },
    counts: { journals: counts.journals, audit: counts.audit, targetSettledAudits: counts.targetSettledAudits,
      targetAcceptedAudits: counts.targetAcceptedAudits, targetPreparedAudits: counts.targetPreparedAudits }
  };
  writeFileSync(temporaryPath, JSON.stringify(witness), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporaryPath, checkpointPath);
  const parked = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(parked, 0, 0);
}

DatabaseSync.prototype.prepare = function (sql, ...args) {
  const statement = Reflect.apply(nativePrepare, this, [sql, ...args]);
  if (sql === finalizeSql) finalizing.add(this);
  return statement;
};

DatabaseSync.prototype.exec = function (sql, ...args) {
  if (sql === 'ROLLBACK') finalizing.delete(this);
  if (sql === 'COMMIT') {
    const tagged = finalizing.delete(this);
    if (tagged) {
      try { beforeCommit(this); }
      catch { throw new Error('Finalization commit gate invariant failed'); }
    }
  }
  return Reflect.apply(nativeExec, this, [sql, ...args]);
};
