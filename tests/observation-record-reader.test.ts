import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EventObservationStore, EventObservationStoreError, readObservationRecord } from '../src/event-index-store.ts';
import { settlementInterface, type IndexedBlock, type ObservationContext, type ObservedSettlement } from '../src/event-observation.ts';

const hash = (byte: string) => '0x' + byte.repeat(32);
const context: ObservationContext = { chainId: 31337, genesisHash: hash('11'), router: '0x' + '22'.repeat(20),
  startBlock: 5, confirmations: 2 };
const first: IndexedBlock = { number: 5, hash: hash('55'), parentHash: hash('44') };
const second: IndexedBlock = { number: 6, hash: hash('66'), parentHash: first.hash };
const third: IndexedBlock = { number: 7, hash: hash('77'), parentHash: second.hash };
const payer = '0x' + 'ab'.repeat(20);
const workRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../work');
const prefix = 'observation-record-reader-';

function event(block = first, index = 0): ObservedSettlement {
  const value = { blockNumber: block.number, blockHash: block.hash, transactionHash: hash(block.number === 7 ? 'bb' : 'aa'),
    transactionIndex: 0, logIndex: index, paymentId: hash(index === 0 ? 'c1' : index === 1 ? 'c2' : 'c3'),
    payer, payee: '0x' + '32'.repeat(20), token: '0x' + '33'.repeat(20), amount: String(index + 1), nonce: String(index) };
  const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
    [value.paymentId, value.payer, value.payee, value.token, value.amount, value.nonce]);
  return { ...value, topics: encoded.topics, data: encoded.data };
}
const identity = (index = 0) => ({ payer, paymentId: event(first, index).paymentId });
function rows(db: DatabaseSync, sql: string) {
  const query = db.prepare(sql); query.setReadBigInts(true); return query.all();
}
function snapshot(db: DatabaseSync) {
  const tables = rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  const state = {
    schema: rows(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name'),
    tables: tables.map(table => ({ name: table.name, rows: rows(db,
      'SELECT * FROM "' + String(table.name).replaceAll('"', '""') + '"').map(row =>
      JSON.stringify(row, (_, value) => typeof value === 'bigint' ? { integer: value.toString() } : value)).sort() })),
    application: rows(db, 'PRAGMA application_id'), version: rows(db, 'PRAGMA user_version'),
    mode: rows(db, 'PRAGMA journal_mode')
  };
  return createHash('sha256').update(JSON.stringify(state, (_, value) =>
    typeof value === 'bigint' ? { integer: value.toString() } : value)).digest('hex');
}
function fixture(run: (store: EventObservationStore, path: string) => void, populated = true) {
  mkdirSync(workRoot, { recursive: true }); const directory = mkdtempSync(join(workRoot, prefix));
  const path = join(directory, 'observations.sqlite'), store = new EventObservationStore(path, context);
  let passed = false;
  try {
    if (populated) { store.appendBlock(null, first, [event(), event(first, 1)]); store.appendBlock(store.checkpoint(), second, []); }
    run(store, path); passed = true;
  } finally {
    store.close();
    if (passed) {
      const actual = realpathSync(directory);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.equal(dirname(resolve(directory)), workRoot);
      assert.ok(basename(actual).startsWith(prefix)); rmSync(actual, { recursive: true, force: true });
    }
  }
}
function readUnchanged(store: EventObservationStore, path: string, run: (reader: DatabaseSync) => void) {
  const before = snapshot(store.db), changes = store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const version = store.db.prepare('PRAGMA data_version').get()!.data_version;
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.exec('BEGIN'); const readBefore = snapshot(reader);
    run(reader);
    assert.equal(reader.isTransaction, true, 'The caller must retain its snapshot transaction');
    assert.equal(reader.prepare('SELECT total_changes() AS n').get()!.n, 0);
    assert.equal(snapshot(reader), readBefore); reader.exec('COMMIT');
  } finally { if (reader.isTransaction) reader.exec('ROLLBACK'); reader.close(); }
  assert.equal(snapshot(store.db), before);
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get()!.n, changes);
  assert.equal(store.db.prepare('PRAGMA data_version').get()!.data_version, version);
}
function refusal(read: () => unknown) {
  assert.throws(read, error => error instanceof EventObservationStoreError &&
    error.message === 'Event observation storage is invalid or unavailable');
}

test('read-only observation lookup distinguishes two identities in one transaction without changing the caller snapshot', () => fixture((store, path) => {
  readUnchanged(store, path, reader => {
    const one = readObservationRecord(reader, identity(), 5), two = readObservationRecord(reader, identity(1), 5);
    assert.deepEqual(one.context, context); assert.deepEqual(one.checkpoint, { number: 6, hash: second.hash });
    assert.deepEqual(one.recordedBlock, { header: first, eventCount: 2, events: [event(), event(first, 1)] });
    assert.deepEqual(one.observation, event()); assert.deepEqual(two.observation, event(first, 1));
    assert.equal(one.observation!.transactionHash, two.observation!.transactionHash);
    assert.notEqual(one.observation!.logIndex, two.observation!.logIndex);
    one.context.confirmations = 99; one.checkpoint!.hash = hash('ff');
    one.recordedBlock!.events[0].amount = '999'; (one.observation!.topics as string[])[0] = hash('ff');
    assert.deepEqual(readObservationRecord(reader, identity(), 5).observation, event());
    const mixed = { payer: '0x' + payer.slice(2).toUpperCase(), paymentId: '0x' + identity().paymentId.slice(2).toUpperCase() };
    assert.deepEqual(readObservationRecord(reader, mixed, 5).observation, event());
  });
}));

test('read-only observation lookup preserves empty checkpoints and reports excluded or lagging target blocks as absent', () => {
  fixture((store, path) => readUnchanged(store, path, reader => {
    const result = readObservationRecord(reader, identity(), 5);
    assert.deepEqual(result, { context, checkpoint: null, recordedBlock: null, observation: null });
  }), false);
  fixture((store, path) => readUnchanged(store, path, reader => {
    for (const number of [4, 7]) {
      const result = readObservationRecord(reader, { payer, paymentId: hash('ff') }, number);
      assert.deepEqual(result.checkpoint, { number: 6, hash: second.hash });
      assert.equal(result.recordedBlock, null); assert.equal(result.observation, null);
    }
  }));
});

test('read-only observation lookup returns a logical identity at another valid retained block', () => fixture((store, path) => {
  store.appendBlock(store.checkpoint(), third, [event(third, 2)]);
  readUnchanged(store, path, reader => {
    const result = readObservationRecord(reader, identity(2), 6);
    assert.deepEqual(result.recordedBlock, { header: second, eventCount: 0, events: [] });
    assert.deepEqual(result.observation, event(third, 2)); assert.deepEqual(result.checkpoint, { number: 7, hash: third.hash });
    const excluded = readObservationRecord(reader, identity(2), 4);
    assert.equal(excluded.recordedBlock, null); assert.deepEqual(excluded.observation, event(third, 2));
  });
}));

test('a missing recorded block inside stored boundaries remains a missing point record rather than coverage proof', () => fixture((store, path) => {
  store.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM observed_events WHERE block_number=5; DELETE FROM observed_blocks WHERE number=5;');
  readUnchanged(store, path, reader => {
    const result = readObservationRecord(reader, identity(), 5);
    assert.deepEqual(result.checkpoint, { number: 6, hash: second.hash });
    assert.equal(result.recordedBlock, null); assert.equal(result.observation, null);
  });
}));

test('read-only observation lookup refuses inconsistent selected counts ABI bytes references and transaction ordering', () => {
  const corruptions = [
    "UPDATE observed_blocks SET event_count=1 WHERE number=5",
    "UPDATE observed_events SET amount='9' WHERE log_index=0",
    "UPDATE observed_events SET topics='[\"private-fixture-canary\"]' WHERE log_index=0",
    "UPDATE observed_events SET block_hash='" + hash('ee') + "' WHERE log_index=0",
    "UPDATE observed_events SET transaction_index=1 WHERE log_index=1",
    "UPDATE observed_events SET payer='" + '0x' + payer.slice(2).toUpperCase() + "' WHERE log_index=0"
  ];
  for (const sql of corruptions) fixture((store, path) => {
    store.db.exec('PRAGMA foreign_keys=OFF'); store.db.exec(sql);
    readUnchanged(store, path, reader => refusal(() => readObservationRecord(reader, identity(), 5)));
  });
});

test('a logical identity outside the selected block must still reference a valid retained header', () => {
  for (const sql of [
    'DELETE FROM observed_blocks WHERE number=5',
    "UPDATE observed_events SET block_hash='" + hash('ee') + "' WHERE block_number=5"
  ]) fixture((store, path) => {
    store.db.exec('PRAGMA foreign_keys=OFF'); store.db.exec(sql);
    readUnchanged(store, path, reader => refusal(() => readObservationRecord(reader, identity(), 6)));
  });
});

test('read-only observation reads refuse malformed stored context or checkpoint while preserving caller ownership', () => {
  for (const sql of [
    'PRAGMA ignore_check_constraints=ON; UPDATE observation_context SET chain_id=9007199254740992',
    "UPDATE observation_context SET genesis_hash='private-fixture-canary'",
    "UPDATE observation_checkpoint SET hash='" + hash('ee') + "'"
  ]) fixture((store, path) => {
    store.db.exec('PRAGMA foreign_keys=OFF'); store.db.exec(sql);
    readUnchanged(store, path, reader => refusal(() => readObservationRecord(reader, identity(), 5)));
  });
});

test('observation reads reject invalid lookup inputs and absent caller transactions without writing', () => fixture((store, path) => {
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const before = snapshot(reader); refusal(() => readObservationRecord(reader, identity(), 5));
    assert.equal(reader.isTransaction, false); assert.equal(snapshot(reader), before);
    reader.exec('BEGIN');
    for (const number of [-1, 1.5, Number.MAX_SAFE_INTEGER, NaN])
      refusal(() => readObservationRecord(reader, identity(), number));
    for (const input of [{ payer: 'private-fixture-canary', paymentId: hash('c1') },
      { payer: '0x' + '00'.repeat(20), paymentId: hash('c1') }, { payer, paymentId: hash('00') }])
      refusal(() => readObservationRecord(reader, input, 5));
    assert.equal(reader.isTransaction, true); assert.equal(snapshot(reader), before); reader.exec('ROLLBACK');
  } finally { reader.close(); }
}));

test('read-only observation reads refuse empty foreign and unsupported schemas without initializing them', () => {
  mkdirSync(workRoot, { recursive: true }); const directory = mkdtempSync(join(workRoot, prefix));
  let passed = false;
  try {
    for (const [name, sql] of [['empty', ''], ['foreign', "CREATE TABLE private_rows(secret TEXT); INSERT INTO private_rows VALUES('retained-private-fixture');"],
      ['unsupported', 'CREATE TABLE observation_context(singleton INTEGER, version INTEGER);']] as const) {
      const path = join(directory, name + '.sqlite'), writer = new DatabaseSync(path);
      try {
        if (sql) writer.exec(sql); const before = snapshot(writer), changes = writer.prepare('SELECT total_changes() AS n').get()!.n;
        const reader = new DatabaseSync(path, { readOnly: true });
        try {
          reader.exec('BEGIN'); refusal(() => readObservationRecord(reader, identity(), 5));
          assert.equal(reader.isTransaction, true); reader.exec('ROLLBACK');
        } finally { reader.close(); }
        assert.equal(snapshot(writer), before); assert.equal(writer.prepare('SELECT total_changes() AS n').get()!.n, changes);
      } finally { writer.close(); }
    }
    passed = true;
  } finally {
    if (passed) {
      const actual = realpathSync(directory);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.ok(basename(actual).startsWith(prefix));
      rmSync(actual, { recursive: true, force: true });
    }
  }
});

test('read-only observation lookup accepts the full block budget and refuses a valid row beyond the sentinel boundary', { timeout: 60000 }, () => fixture((store, path) => {
  store.appendBlock(null, first, []);
  const insert = store.db.prepare('INSERT INTO observed_events (block_number,block_hash,transaction_hash,transaction_index,log_index,payment_id,payer,payee,token,amount,nonce,topics,data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  function append(index: number) {
    const paymentId = '0x' + (index + 1).toString(16).padStart(64, '0');
    const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
      [paymentId, payer, '0x' + '32'.repeat(20), '0x' + '33'.repeat(20), '1', String(index)]);
    insert.run(first.number, first.hash, hash('aa'), 0, index, paymentId, payer, '0x' + '32'.repeat(20),
      '0x' + '33'.repeat(20), '1', String(index), JSON.stringify(encoded.topics), encoded.data);
    return paymentId;
  }
  store.db.exec('BEGIN IMMEDIATE');
  let lastPaymentId = '';
  try {
    for (let index = 0; index < 10000; index++) lastPaymentId = append(index);
    store.db.prepare('UPDATE observed_blocks SET event_count=10000 WHERE number=5').run();
    store.db.exec('COMMIT');
  } catch (error) { if (store.db.isTransaction) store.db.exec('ROLLBACK'); throw error; }
  readUnchanged(store, path, reader => {
    const result = readObservationRecord(reader, { payer, paymentId: lastPaymentId }, 5);
    assert.equal(result.recordedBlock!.events.length, 10000); assert.equal(result.recordedBlock!.eventCount, 10000);
    assert.equal(result.observation!.logIndex, 9999); assert.equal(result.recordedBlock!.events[9999].paymentId, lastPaymentId);
  });
  append(10000);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM observed_events WHERE block_number=5').get()!.n, 10001);
  // Every prefix row is valid. A query accidentally truncated to 10,000 would
  // incorrectly accept the old count, hiding the complete extra row.
  readUnchanged(store, path, reader => refusal(() =>
    readObservationRecord(reader, { payer, paymentId: lastPaymentId }, 5)));
}, false));
