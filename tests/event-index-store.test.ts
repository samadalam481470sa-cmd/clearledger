import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EventObservationStore, EventObservationStoreError } from '../src/event-index-store.ts';
import { settlementInterface, type IndexedBlock, type ObservationContext, type ObservedSettlement } from '../src/event-observation.ts';
import { Store } from '../src/store.ts';

const hash = (byte: string) => '0x' + byte.repeat(32);
const context: ObservationContext = { chainId: 31337, genesisHash: hash('11'), router: '0x' + '22'.repeat(20),
  startBlock: 5, confirmations: 2 };
const first: IndexedBlock = { number: 5, hash: hash('55'), parentHash: hash('44') };
const second: IndexedBlock = { number: 6, hash: hash('66'), parentHash: first.hash };
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workRoot = resolve(projectRoot, '../../work');
const prefix = 'event-index-store-';

function event(block = first, index = 0, overrides: Partial<ObservedSettlement> = {}): ObservedSettlement {
  const value = { blockNumber: block.number, blockHash: block.hash, transactionHash: hash('aa'),
    transactionIndex: 0, logIndex: index, paymentId: hash(index === 0 ? '71' : '72'),
    payer: '0x' + '31'.repeat(20), payee: '0x' + '32'.repeat(20), token: '0x' + '33'.repeat(20),
    amount: String(index + 1), nonce: String(index), topics: [] as string[], data: '', ...overrides };
  const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
    [value.paymentId, value.payer, value.payee, value.token, value.amount, value.nonce]);
  return { ...value, topics: encoded.topics, data: encoded.data };
}
function rows(db: DatabaseSync, sql: string) {
  const query = db.prepare(sql); query.setReadBigInts(true);
  return query.all();
}
function snapshot(db: DatabaseSync) {
  return JSON.stringify({
    schema: rows(db, 'SELECT type,name,tbl_name,rootpage,sql FROM sqlite_master ORDER BY type,name'),
    context: rows(db, 'SELECT * FROM observation_context ORDER BY singleton'),
    blocks: rows(db, 'SELECT * FROM observed_blocks ORDER BY number'),
    events: rows(db, 'SELECT * FROM observed_events ORDER BY block_number,log_index'),
    checkpoint: rows(db, 'SELECT * FROM observation_checkpoint ORDER BY singleton')
  }, (_key, value) => typeof value === 'bigint' ? { integer: value.toString() } : value);
}
function changes(store: EventObservationStore) {
  return store.db.prepare('SELECT total_changes() AS changes').get()!.changes;
}
function memory(run: (store: EventObservationStore) => void) {
  const store = new EventObservationStore(':memory:', context);
  try { run(store); } finally { store.close(); }
}
async function directory(run: (path: string) => void | Promise<void>) {
  mkdirSync(workRoot, { recursive: true });
  const path = mkdtempSync(join(workRoot, prefix));
  let passed = false;
  try { await run(path); passed = true; }
  finally {
    if (passed) {
      assert.equal(dirname(path), workRoot); assert.ok(basename(path).startsWith(prefix));
      rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    }
  }
}

test('event observations bind a separate durable identity and restart without data writes', async () => directory(path => {
  const db = join(path, 'events.sqlite'), store = new EventObservationStore(db, context);
  let before: string;
  try {
    assert.deepEqual(store.context(), context); assert.equal(store.checkpoint(), null);
    assert.equal(store.db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    assert.equal(store.db.prepare('PRAGMA synchronous').get()!.synchronous, 2);
    const copy = store.context(); copy.router = '0x' + 'ff'.repeat(20);
    assert.deepEqual(store.context(), context);
    before = snapshot(store.db);
  } finally { store.close(); }
  const reopened = new EventObservationStore(db, { ...context });
  try {
    assert.equal(snapshot(reopened.db), before!); assert.equal(changes(reopened), 0);
    assert.equal(reopened.checkpoint(), null);
  } finally { reopened.close(); }
}));

for (const [name, replacement] of Object.entries({ chainId: 1, genesisHash: hash('12'),
  router: '0x' + '23'.repeat(20), startBlock: 4, confirmations: 3 })) {
  test('event observation identity mismatch preserves the database: ' + name, async () => directory(path => {
    const db = join(path, 'events.sqlite'), store = new EventObservationStore(db, context);
    const before = snapshot(store.db); store.close();
    assert.throws(() => new EventObservationStore(db, { ...context, [name]: replacement }), EventObservationStoreError);
    const reader = new DatabaseSync(db, { readOnly: true });
    try { assert.equal(snapshot(reader), before); } finally { reader.close(); }
  }));
}

test('a financial database and an unmarked database are refused before schema or persistent pragma changes', async () => directory(path => {
  const db = join(path, 'financial.sqlite'), financial = new Store(db);
  financial.db.prepare("INSERT INTO payments(id,fingerprint,payload,signature,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
    .run('fixture', 'private-fixture-fingerprint', '{}', 'private-fixture-signature', 'queued', 'now', 'now');
  const financialState = () => JSON.stringify({ schema: financial.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),
    payments: financial.db.prepare('SELECT * FROM payments').all(), journals: financial.journals(), audit: financial.events(),
    journalMode: financial.db.prepare('PRAGMA journal_mode').get() });
  try {
    const before = financialState();
    assert.throws(() => new EventObservationStore(db, context), error =>
      error instanceof EventObservationStoreError && !error.message.includes('private-fixture'));
    assert.equal(financialState(), before);
  } finally { financial.close(); }
  const otherPath = join(path, 'unknown.sqlite'), other = new DatabaseSync(otherPath);
  try {
    other.exec('CREATE TABLE private_rows(secret TEXT); PRAGMA user_version=17;');
    other.prepare('INSERT INTO private_rows(secret) VALUES(?)').run('retained-private-fixture');
    const before = JSON.stringify({ schema: other.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),
      rows: other.prepare('SELECT * FROM private_rows').all(), journalMode: other.prepare('PRAGMA journal_mode').get(),
      version: other.prepare('PRAGMA user_version').get() });
    assert.equal(other.prepare('PRAGMA journal_mode').get()!.journal_mode, 'delete');
    assert.throws(() => new EventObservationStore(otherPath, context), EventObservationStoreError);
    assert.equal(JSON.stringify({ schema: other.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),
      rows: other.prepare('SELECT * FROM private_rows').all(), journalMode: other.prepare('PRAGMA journal_mode').get(),
      version: other.prepare('PRAGMA user_version').get() }), before);
  } finally { other.close(); }
}));

test('invalid context and relative paths refuse before creating observation files', async () => directory(path => {
  const db = join(path, 'must-not-exist.sqlite');
  for (const invalid of [{ ...context, chainId: 0 }, { ...context, startBlock: Number.MAX_SAFE_INTEGER },
    { ...context, confirmations: 0 }, { ...context, genesisHash: hash('00') }])
    assert.throws(() => new EventObservationStore(db, invalid), EventObservationStoreError);
  assert.equal(existsSync(db), false);
  assert.throws(() => new EventObservationStore('relative-event-observations.sqlite', context), EventObservationStoreError);
}));

test('an unknown sqliteX-prefixed table remains visible to database recognition and is not modified', async () => directory(path => {
  const db = join(path, 'sqlite-prefix.sqlite'), other = new DatabaseSync(db);
  try {
    other.exec('CREATE TABLE sqliteXhidden(value TEXT); PRAGMA user_version=23;');
    other.prepare('INSERT INTO sqliteXhidden(value) VALUES(?)').run('retained-fixture');
    const snapshot = () => JSON.stringify({ schema: other.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),
      rows: other.prepare('SELECT * FROM sqliteXhidden').all(), mode: other.prepare('PRAGMA journal_mode').get(),
      version: other.prepare('PRAGMA user_version').get() });
    const before = snapshot();
    assert.throws(() => new EventObservationStore(db, context), EventObservationStoreError);
    assert.equal(snapshot(), before);
    assert.equal(other.prepare('PRAGMA journal_mode').get()!.journal_mode, 'delete');
  } finally { other.close(); }
}));

test('table-free databases with another application or migration marker are refused unchanged', async () => directory(path => {
  for (const marker of ['application_id', 'user_version'] as const) {
    const db = join(path, marker + '.sqlite'), other = new DatabaseSync(db);
    try {
      other.exec('PRAGMA ' + marker + '=1234');
      const snapshot = () => JSON.stringify({ schema: other.prepare('SELECT * FROM sqlite_master ORDER BY name').all(),
        application: other.prepare('PRAGMA application_id').get(), version: other.prepare('PRAGMA user_version').get(),
        mode: other.prepare('PRAGMA journal_mode').get() });
      const before = snapshot();
      assert.deepEqual(other.prepare('SELECT name FROM sqlite_master').all(), []);
      assert.throws(() => new EventObservationStore(db, context), EventObservationStoreError);
      assert.equal(snapshot(), before);
      assert.equal(other.prepare('PRAGMA journal_mode').get()!.journal_mode, 'delete');
      assert.equal(other.isTransaction, false);
    } finally { other.close(); }
  }
}));

test('an atomic block may contain multiple events from one transaction and advances across an empty block', async () => directory(path => {
  const db = join(path, 'events.sqlite'), store = new EventObservationStore(db, context);
  const events = [event(), event(first, 1)];
  let state: string;
  try {
    assert.deepEqual(store.appendBlock(null, first, events), { replay: false, checkpoint: { number: 5, hash: first.hash } });
    assert.equal(new Set(store.eventsForBlock(5).map(row => row.transactionHash)).size, 1);
    assert.equal(store.eventsForBlock(5).length, 2);
    const exposed = store.eventsForBlock(5); (exposed[0].topics as string[])[0] = hash('ff'); exposed[0].amount = '999';
    assert.deepEqual(store.eventsForBlock(5), events);
    const current = store.checkpoint(); assert.ok(current); current.hash = hash('ff');
    assert.equal(store.checkpoint()!.hash, first.hash);
    store.appendBlock(store.checkpoint(), second, []);
    assert.deepEqual(store.checkpoint(), { number: 6, hash: second.hash });
    assert.deepEqual(store.eventsForBlock(6), []);
    assert.equal(store.db.prepare('SELECT event_count FROM observed_blocks WHERE number=6').get()!.event_count, 0);
    state = snapshot(store.db);
  } finally { store.close(); }
  const reopened = new EventObservationStore(db, context);
  try { assert.equal(snapshot(reopened.db), state!); assert.equal(reopened.eventsForBlock(5).length, 2); }
  finally { reopened.close(); }
}));

test('exact historical replay is a no-write operation preserving the latest checkpoint', () => memory(store => {
  const events = [event(), event(first, 1)];
  store.appendBlock(null, first, events); store.appendBlock(store.checkpoint(), second, []);
  const before = snapshot(store.db), count = changes(store);
  assert.deepEqual(store.appendBlock(store.checkpoint(), first, events), { replay: true, checkpoint: { number: 6, hash: second.hash } });
  assert.equal(snapshot(store.db), before); assert.equal(changes(store), count);
  assert.equal(store.appendBlock(store.checkpoint(), second, []).replay, true);
  assert.equal(changes(store), count);
}));

for (const kind of ['missing', 'extra', 'changed', 'duplicate-index', 'reversed', 'different-header']) {
  test('inexact block replay refuses without writes: ' + kind, () => memory(store => {
    const events = [event(), event(first, 1)]; store.appendBlock(null, first, events);
    const before = snapshot(store.db), count = changes(store);
    let offered = events, header = first;
    if (kind === 'missing') offered = events.slice(0, 1);
    if (kind === 'extra') offered = [...events, event(first, 2, { paymentId: hash('73') })];
    if (kind === 'changed') offered = [event(first, 0, { amount: '99' }), events[1]];
    if (kind === 'duplicate-index') offered = [events[0], event(first, 0, { paymentId: hash('73') })];
    if (kind === 'reversed') offered = [...events].reverse();
    if (kind === 'different-header') header = { ...first, parentHash: hash('43') };
    assert.throws(() => store.appendBlock(store.checkpoint(), header, offered), EventObservationStoreError);
    assert.equal(snapshot(store.db), before); assert.equal(changes(store), count);
  }));
}

test('gaps, parent mismatches and duplicate payer/payment identities cannot advance the checkpoint', () => memory(store => {
  const initial = event(); store.appendBlock(null, first, [initial]);
  const before = snapshot(store.db);
  for (const [block, events] of [
    [{ ...second, number: 7 }, []], [{ ...second, parentHash: hash('ff') }, []],
    [second, [event(second, 0, { paymentId: initial.paymentId })]]
  ] as [IndexedBlock, ObservedSettlement[]][])
    assert.throws(() => store.appendBlock(store.checkpoint(), block, events), EventObservationStoreError);
  assert.equal(snapshot(store.db), before);
}));

test('a stale second writer refuses its old checkpoint and may continue only from the current one', async () => directory(path => {
  const db = join(path, 'events.sqlite'), one = new EventObservationStore(db, context), two = new EventObservationStore(db, context);
  try {
    const stale = two.checkpoint(); one.appendBlock(null, first, [event()]);
    const before = snapshot(one.db), count = changes(two);
    assert.throws(() => two.appendBlock(stale, second, []), EventObservationStoreError);
    assert.equal(snapshot(one.db), before); assert.equal(changes(two), count);
    two.appendBlock(two.checkpoint(), second, []); assert.equal(one.checkpoint()!.number, 6);
  } finally { one.close(); two.close(); }
}));

test('a checkpoint write failure rolls back its block and all observations together', () => memory(store => {
  store.appendBlock(null, first, []);
  store.db.exec("CREATE TRIGGER refuse_checkpoint BEFORE UPDATE ON observation_checkpoint BEGIN SELECT RAISE(ABORT,'private-trigger-detail'); END");
  const before = snapshot(store.db);
  assert.throws(() => store.appendBlock(store.checkpoint(), second, [event(second)]), error =>
    error instanceof EventObservationStoreError && !error.message.includes('private-trigger-detail'));
  assert.equal(snapshot(store.db), before); assert.equal(store.db.isTransaction, false);
  store.db.exec('DROP TRIGGER refuse_checkpoint');
  assert.equal(store.appendBlock(store.checkpoint(), second, [event(second)]).replay, false);
}));

test('an append cannot roll back a caller-owned transaction when its BEGIN fails', () => memory(store => {
  store.db.exec('BEGIN IMMEDIATE');
  store.db.prepare('INSERT INTO observed_blocks(number,hash,parent_hash,event_count) VALUES(?,?,?,0)').run(5, first.hash, first.parentHash);
  try {
    assert.throws(() => store.appendBlock(null, first, []), EventObservationStoreError);
    assert.equal(store.db.isTransaction, true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM observed_blocks').get()!.count, 1);
  } finally { store.db.exec('ROLLBACK'); }
  assert.equal(store.checkpoint(), null);
}));

test('unsafe persisted integer context is refused without rounding or repair', () => memory(store => {
  store.db.exec('PRAGMA ignore_check_constraints=ON');
  store.db.prepare('UPDATE observation_context SET chain_id=?').run(9007199254740993n);
  const before = snapshot(store.db);
  assert.throws(() => store.context(), EventObservationStoreError);
  assert.throws(() => store.appendBlock(null, first, []), EventObservationStoreError);
  assert.equal(snapshot(store.db), before);
  assert.equal(rows(store.db, 'SELECT chain_id FROM observation_context')[0].chain_id, 9007199254740993n);
}));

async function within<T>(pending: Promise<T>, milliseconds = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Event observation fixture exceeded its bound')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}

test('SIGKILL before append COMMIT exposes no partial observation block and a reopened writer commits it once', {
  timeout: 30000
}, async t => directory(async path => {
  const db = join(path, 'events.sqlite'), events = [event(second), event(second, 1)];
  const initial = new EventObservationStore(db, context);
  let before: string;
  try { initial.appendBlock(null, first, []); before = snapshot(initial.db); }
  finally { initial.close(); }
  writeFileSync(join(path, 'event-index-crash-input.json'), JSON.stringify({ context, block: second, events }), { flag: 'wx', mode: 0o600 });
  let child: ChildProcess | undefined, closed = false, stopping: Promise<void> | undefined;
  let closePromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  async function kill() {
    if (!stopping) stopping = (async () => {
      if (!child || closed) return;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await within(closePromise!, 5000);
    })();
    return stopping;
  }
  try {
    child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/event-index-crash.ts', import.meta.url)), db],
      { cwd: projectRoot, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
          TSX_DISABLE_CACHE: '1', TMP: path, TEMP: path, TMPDIR: path } });
    closePromise = new Promise((done, fail) => {
      child!.once('close', (code, signal) => { closed = true; done({ code, signal }); });
      child!.once('error', () => fail(new Error('Event observation child could not start')));
    });
    void closePromise.catch(() => {}); child.stderr!.on('data', () => {});
    const markerPath = join(path, 'event-index-before-commit.json');
    const deadline = performance.now() + 15000;
    while (!existsSync(markerPath)) {
      if (closed || child.exitCode !== null || child.signalCode !== null || performance.now() >= deadline)
        throw new Error('Event observation child did not expose the pre-COMMIT checkpoint');
      await new Promise(done => setTimeout(done, 20));
    }
    const witness = JSON.parse(readFileSync(markerPath, 'utf8'));
    assert.deepEqual(witness, { pid: child.pid, transactionOpen: true, blocks: 2, events: 2,
      checkpoint: { number: 6, hash: second.hash } });
    const heldReader = new DatabaseSync(db, { readOnly: true });
    try { assert.equal(snapshot(heldReader), before); } finally { heldReader.close(); }
    await kill(); assert.equal((await closePromise).signal, 'SIGKILL'); assert.equal(closed, true);
    const reopenedReader = new DatabaseSync(db, { readOnly: true });
    try { assert.equal(snapshot(reopenedReader), before); } finally { reopenedReader.close(); }
    const recovered = new EventObservationStore(db, context);
    try {
      assert.deepEqual(recovered.checkpoint(), { number: 5, hash: first.hash });
      assert.equal(recovered.appendBlock(recovered.checkpoint(), second, events).replay, false);
      const committed = snapshot(recovered.db), count = changes(recovered);
      assert.equal(recovered.appendBlock(recovered.checkpoint(), second, events).replay, true);
      assert.equal(snapshot(recovered.db), committed); assert.equal(changes(recovered), count);
      assert.equal(recovered.eventsForBlock(6).length, 2);
    } finally { recovered.close(); }
    t.diagnostic(JSON.stringify({ boundary: 'before-observation-commit', writerOpenTransaction: true,
      writerBlocks: 2, writerEvents: 2, committedReaderBlocks: 1, committedReaderEvents: 0,
      confirmedClose: true, exactRollbackBeforeReopen: true, recoveredEvents: 2, replayWrites: 0 }));
  } finally { await kill(); }
}));
