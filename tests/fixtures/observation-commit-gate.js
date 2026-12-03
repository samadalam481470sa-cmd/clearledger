import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Test-only --import preload. Park the actual one-shot CLI after its block,
// events and checkpoint writes, immediately before native SQLite COMMIT.
// The parent owns these files and terminates the child; no release or prod switch.
const checkpointSql = 'UPDATE observation_checkpoint SET number=?,hash=? WHERE singleton=1';
const nativePrepare = DatabaseSync.prototype.prepare;
const nativeExec = DatabaseSync.prototype.exec;
const appending = new WeakSet();
const hashPattern = /^0x[0-9a-f]{64}(?![\s\S])/;

function invariant(condition) {
  if (!condition) throw new Error('Observation commit gate invariant failed');
}
function samePath(left, right) {
  const a = resolve(left), b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

let dbPath, target, checkpointPath, temporaryPath;
try {
  invariant(typeof process.env.INDEXER_DB_PATH === 'string' && isAbsolute(process.env.INDEXER_DB_PATH));
  dbPath = resolve(process.env.INDEXER_DB_PATH);
  const directory = dirname(dbPath);
  invariant(lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink() &&
    samePath(realpathSync(directory), directory));
  invariant(lstatSync(dbPath).isFile() && !lstatSync(dbPath).isSymbolicLink() && samePath(realpathSync(dbPath), dbPath));
  const targetPath = join(directory, 'observation-gate-target.json');
  checkpointPath = join(directory, 'observation-gate-checkpoint.json');
  temporaryPath = join(directory, `observation-gate-checkpoint.json.${process.pid}.tmp`);
  invariant([targetPath, checkpointPath, temporaryPath].every(path =>
    samePath(dirname(path), directory) && !samePath(path, dbPath)));
  const stat = lstatSync(targetPath);
  invariant(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 512);
  target = JSON.parse(readFileSync(targetPath, 'utf8'));
  invariant(target && typeof target === 'object' && !Array.isArray(target) &&
    Object.keys(target).sort().join(',') === 'hash,number' &&
    Number.isSafeInteger(target.number) && target.number > 0 && target.number <= 64 &&
    typeof target.hash === 'string' && hashPattern.test(target.hash) && !/^0x0{64}$/.test(target.hash));
  invariant(!existsSync(checkpointPath) && !existsSync(temporaryPath));
} catch {
  throw new Error('Observation commit gate configuration is invalid');
}

function query(connection, sql) { return Reflect.apply(nativePrepare, connection, [sql]); }

function beforeCommit(connection) {
  const database = query(connection, 'PRAGMA database_list').all().find(row => row.name === 'main');
  if (!database || typeof database.file !== 'string' || !samePath(database.file, dbPath)) return;
  const checkpoint = query(connection, 'SELECT number,hash FROM observation_checkpoint WHERE singleton=1').get();
  if (!checkpoint || checkpoint.number !== target.number) return;
  invariant(connection.isTransaction === true && checkpoint.hash === target.hash);
  const block = query(connection, 'SELECT number,hash,parent_hash,event_count FROM observed_blocks WHERE number=?').get(target.number);
  invariant(block && block.hash === target.hash && block.event_count === 2 &&
    typeof block.parent_hash === 'string' && hashPattern.test(block.parent_hash));
  const previous = query(connection, 'SELECT hash FROM observed_blocks WHERE number=?').get(target.number - 1);
  invariant(previous && previous.hash === block.parent_hash);
  const counts = query(connection, `SELECT
    (SELECT COUNT(*) FROM observed_blocks) AS blocks,
    (SELECT COUNT(*) FROM observed_events) AS events,
    (SELECT COUNT(*) FROM observed_events WHERE block_number=?) AS targetEvents`).get(target.number);
  invariant(counts.blocks === target.number + 1 && counts.events === 2 && counts.targetEvents === 2);
  const events = query(connection, `SELECT block_number,block_hash,transaction_hash,transaction_index,
    log_index,payment_id,payer,payee,token,amount,nonce FROM observed_events WHERE block_number=? ORDER BY log_index`)
    .all(target.number);
  invariant(events.length === 2 && events.every(event => event.block_hash === target.hash));
  const witness = { pid: process.pid, boundary: 'before-observation-commit', transactionOpen: true,
    checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
    block: { number: block.number, hash: block.hash, parentHash: block.parent_hash, eventCount: block.event_count },
    counts: { blocks: counts.blocks, events: counts.events, targetEvents: counts.targetEvents },
    // Explicit public event columns only; no financial rows or credentials.
    events: events.map(event => ({ blockNumber: event.block_number, blockHash: event.block_hash,
      transactionHash: event.transaction_hash, transactionIndex: event.transaction_index, logIndex: event.log_index,
      paymentId: event.payment_id, payer: event.payer, payee: event.payee, token: event.token,
      amount: event.amount, nonce: event.nonce })) };
  writeFileSync(temporaryPath, JSON.stringify(witness), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporaryPath, checkpointPath);
  const parked = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(parked, 0, 0);
}

DatabaseSync.prototype.prepare = function (sql, ...args) {
  const statement = Reflect.apply(nativePrepare, this, [sql, ...args]);
  if (sql === checkpointSql) appending.add(this);
  return statement;
};
DatabaseSync.prototype.exec = function (sql, ...args) {
  if (sql === 'ROLLBACK') appending.delete(this);
  if (sql === 'COMMIT' && appending.delete(this)) {
    try { beforeCommit(this); }
    catch { throw new Error('Observation commit gate invariant failed'); }
  }
  return Reflect.apply(nativeExec, this, [sql, ...args]);
};
