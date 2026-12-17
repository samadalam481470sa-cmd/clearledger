import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EventIndexEvidenceInvalid, EventIndexEvidenceUnavailable, EventIndexReorganization,
  indexSettlementEvents, type EventIndexBlock, type EventIndexLog, type EventIndexProvider,
  type EventIndexStore
} from '../src/event-indexer.ts';
import {
  MAX_EVENTS_PER_BLOCK, MAX_INDEXED_BLOCK, SETTLEMENT_TOPIC, settlementInterface,
  type Checkpoint, type IndexedBlock, type ObservationContext, type ObservedSettlement
} from '../src/event-observation.ts';

const hash = (number: number) => '0x' + number.toString(16).padStart(64, '0');
const zeroHash = '0x' + '00'.repeat(32);
const router = '0x' + 'aa'.repeat(20), payer = '0x' + '11'.repeat(20);
const payee = '0x' + '22'.repeat(20), token = '0x' + '33'.repeat(20);
const blockHash = (number: number) => hash(0xabcdef + number);
const transactionHash = (number: number, index = 0) => hash(1000 + number * 10 + index);
const context: ObservationContext = { chainId: 31337, genesisHash: blockHash(0), router,
  startBlock: 1, confirmations: 1 };

class MemoryStore implements EventIndexStore {
  tip: Checkpoint | null = null;
  appends: { expected: Checkpoint | null; header: IndexedBlock; events: ObservedSettlement[] }[] = [];
  constructor(readonly identity = { ...context }) {}
  context() { return { ...this.identity }; }
  checkpoint() { return this.tip === null ? null : { ...this.tip }; }
  appendBlock(expected: Checkpoint | null, header: IndexedBlock, events: readonly ObservedSettlement[]) {
    assert.ok(JSON.stringify(expected) === JSON.stringify(this.tip), 'The runner must use its latest captured checkpoint');
    this.appends.push(structuredClone({ expected, header, events: [...events] }));
    this.tip = { number: header.number, hash: header.hash };
    return { replay: false, checkpoint: { ...this.tip } };
  }
  snapshot() { return JSON.stringify({ tip: this.tip, appends: this.appends }); }
}

function fixture(blocks = 3, identity: ObservationContext = context) {
  const store = new MemoryStore({ ...identity });
  const headers = new Map<number, EventIndexBlock>();
  const logs = new Map<number, EventIndexLog[]>();
  for (let number = 0; number <= blocks; number++) headers.set(number, {
    number, hash: blockHash(number), parentHash: number === 0 ? zeroHash : blockHash(number - 1),
    transactions: number === 0 ? [] : [transactionHash(number), transactionHash(number, 1)]
  });
  const calls = { network: 0, head: 0, blocks: [] as number[], filters: [] as Parameters<EventIndexProvider['getLogs']>[0][] };
  const provider: EventIndexProvider = {
    async getNetwork() { calls.network++; return { chainId: BigInt(identity.chainId) }; },
    async getBlockNumber() { calls.head++; return blocks; },
    async getBlock(number) { calls.blocks.push(number); return structuredClone(headers.get(number) ?? null); },
    async getLogs(filter) { calls.filters.push(structuredClone(filter)); return structuredClone(logs.get(filter.fromBlock) ?? []); }
  };
  return { store, provider, headers, logs, calls };
}
function event(number: number, logIndex = 0, transactionIndex = 0, paymentId = hash(number * 100 + logIndex + 1)): EventIndexLog {
  const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
    [paymentId, payer, payee, token, '1250000', String(logIndex)]);
  return { address: router, blockNumber: number, blockHash: blockHash(number),
    transactionHash: transactionHash(number, transactionIndex), transactionIndex, index: logIndex,
    removed: false, topics: [...encoded.topics], data: encoded.data };
}
async function refused(f: ReturnType<typeof fixture>, error: new (...args: never[]) => Error = EventIndexEvidenceInvalid) {
  const before = f.store.snapshot();
  await assert.rejects(indexSettlementEvents(f.store, f.provider), error);
  assert.ok(f.store.snapshot() === before, 'Rejected evidence must preserve every observation and checkpoint');
}

test('a bounded event pass indexes empty blocks and multiple same-transaction events in canonical log order', async () => {
  const f = fixture();
  f.logs.set(1, [event(1, 7), event(1, 3), event(1, 9, 1)]);
  f.logs.set(3, [event(3, 2)]);
  const report = await indexSettlementEvents(f.store, f.provider, 3);
  assert.deepEqual(report, { fromBlock: 1, nextBlock: 4, indexedBlocks: 3, indexedEvents: 4,
    confirmedHead: 3, checkpoint: { number: 3, hash: blockHash(3) } });
  assert.deepEqual(f.store.appends.map(row => row.events.length), [3, 0, 1]);
  assert.deepEqual(f.store.appends[0].events.map(row => row.logIndex), [3, 7, 9]);
  assert.equal(f.store.appends[0].events[0].transactionHash, f.store.appends[0].events[1].transactionHash);
  assert.deepEqual(f.calls.filters, [1, 2, 3].map(number => ({ address: router,
    topics: [SETTLEMENT_TOPIC], fromBlock: number, toBlock: number })));
});

test('resuming a bounded event pass starts after the retained checkpoint without reindexing earlier blocks', async () => {
  const f = fixture(4);
  assert.equal((await indexSettlementEvents(f.store, f.provider, 2)).nextBlock, 3);
  assert.equal(f.store.appends.length, 2);
  const report = await indexSettlementEvents(f.store, f.provider, 1);
  assert.equal(report.fromBlock, 3); assert.equal(report.nextBlock, 4);
  assert.deepEqual(f.calls.filters.map(filter => filter.fromBlock), [1, 2, 3]);
  assert.deepEqual(f.store.appends.map(row => row.expected?.number ?? null), [null, 1, 2]);
});

test('the default event budget is 32 and invalid budgets stop before store or provider access', async () => {
  const f = fixture(40);
  assert.equal((await indexSettlementEvents(f.store, f.provider)).indexedBlocks, 32);
  for (const budget of [0, -1, 0.5, NaN, Infinity, 65, Number.MAX_SAFE_INTEGER]) {
    const never = () => { throw new Error('Invalid budget entered an operation'); };
    await assert.rejects(indexSettlementEvents({ context: never, checkpoint: never, appendBlock: never },
      { getNetwork: never, getBlockNumber: never, getBlock: never, getLogs: never }, budget), RangeError);
  }
});

test('an unconfirmed chain still verifies identity before returning an empty confirmed horizon', async () => {
  const f = fixture(0, { ...context, startBlock: 0, confirmations: 2 });
  assert.deepEqual(await indexSettlementEvents(f.store, f.provider), { fromBlock: 0, nextBlock: 0,
    indexedBlocks: 0, indexedEvents: 0, confirmedHead: null, checkpoint: null });
  assert.equal(f.calls.network, 1); assert.deepEqual(f.calls.blocks, [0]);
  assert.equal(f.calls.filters.length, 0); assert.equal(f.store.appends.length, 0);
});

test('genesis can be the first indexed empty block and its next cursor is one', async () => {
  const f = fixture(0, { ...context, startBlock: 0 });
  const report = await indexSettlementEvents(f.store, f.provider);
  assert.equal(report.indexedBlocks, 1); assert.equal(report.nextBlock, 1);
  assert.equal(f.store.appends[0].header.parentHash, zeroHash);
});

test('caught-up indexing revalidates its saved checkpoint and does not write', async () => {
  const f = fixture(2);
  await indexSettlementEvents(f.store, f.provider);
  const before = f.store.snapshot(), reads = f.calls.blocks.length, queries = f.calls.filters.length;
  const report = await indexSettlementEvents(f.store, f.provider);
  assert.equal(report.indexedBlocks, 0); assert.equal(report.nextBlock, 3);
  assert.deepEqual(f.calls.blocks.slice(reads), [0, 2]);
  assert.equal(f.calls.filters.length, queries); assert.ok(f.store.snapshot() === before);
});

test('a changed checkpoint or a head below it halts even with no new blocks', async () => {
  for (const changedHash of [true, false]) {
    const f = fixture(2);
    await indexSettlementEvents(f.store, f.provider);
    if (changedHash) f.headers.get(2)!.hash = hash(9999);
    else f.provider.getBlockNumber = async () => 1;
    await refused(f, EventIndexReorganization);
  }
});

test('an unavailable checkpoint or RPC failure preserves caught-up observations', async () => {
  for (const unavailable of [true, false]) {
    const f = fixture(2);
    await indexSettlementEvents(f.store, f.provider);
    if (unavailable) f.headers.delete(2);
    else f.provider.getBlock = async () => { throw new Error('private RPC diagnostic'); };
    await refused(f, EventIndexEvidenceUnavailable);
  }
});

test('loss of confirmation depth retains the saved checkpoint and stops as unavailable', async () => {
  const f = fixture(3, { ...context, confirmations: 2 });
  await indexSettlementEvents(f.store, f.provider);
  f.provider.getBlockNumber = async () => 2;
  await refused(f, EventIndexEvidenceUnavailable);
});

test('confirmation loss during a log read preserves the committed prefix and retries the same block', async () => {
  const f = fixture(3, { ...context, confirmations: 2 });
  f.logs.set(1, [event(1)]);
  f.logs.set(2, [event(2)]);
  const descendant = f.headers.get(3)!;
  const getLogs = f.provider.getLogs;
  let head = 3;
  f.provider.getBlockNumber = async () => head;
  f.provider.getLogs = async filter => {
    const logs = await getLogs(filter);
    if (filter.fromBlock === 2) {
      // Dropping the descendant leaves the selected block and its events canonical.
      head = 2;
      f.headers.delete(3);
    }
    return logs;
  };

  await assert.rejects(indexSettlementEvents(f.store, f.provider), EventIndexEvidenceUnavailable);
  assert.deepEqual(f.store.checkpoint(), { number: 1, hash: blockHash(1) });
  assert.deepEqual(f.store.appends.map(row => row.header.number), [1]);
  assert.deepEqual(f.store.appends[0].events.map(row => row.paymentId), [hash(101)]);
  const prefix = structuredClone(f.store.appends);

  f.headers.set(3, { ...descendant, hash: hash(9999) });
  f.provider.getLogs = getLogs;
  head = 3;
  assert.deepEqual(await indexSettlementEvents(f.store, f.provider), { fromBlock: 2, nextBlock: 3,
    indexedBlocks: 1, indexedEvents: 1, confirmedHead: 2, checkpoint: { number: 2, hash: blockHash(2) } });
  assert.deepEqual(f.store.appends.slice(0, 1), prefix);
  assert.deepEqual(f.store.appends.map(row => row.header.number), [1, 2]);
  assert.deepEqual(f.store.appends[1].events.map(row => row.paymentId), [hash(201)]);
  assert.deepEqual(f.calls.filters.map(filter => filter.fromBlock), [1, 2, 2]);
});

test('wrong network or genesis refuses a pass before logs or writes', async () => {
  for (const wrongNetwork of [true, false]) {
    const f = fixture();
    if (wrongNetwork) f.provider.getNetwork = async () => ({ chainId: 1n });
    else f.headers.get(0)!.hash = hash(9999);
    await refused(f);
    assert.equal(f.calls.filters.length, 0);
  }
});

test('a nonzero initial start verifies the preceding canonical parent before fetching events', async () => {
  const f = fixture(3, { ...context, startBlock: 3 });
  f.headers.get(3)!.parentHash = hash(9999);
  await refused(f, EventIndexReorganization);
  assert.equal(f.calls.filters.length, 0);
});

test('a later parent mismatch retains earlier atomic block commits in the same bounded pass', async () => {
  const f = fixture();
  f.logs.set(1, [event(1)]); f.headers.get(2)!.parentHash = hash(9999);
  await assert.rejects(indexSettlementEvents(f.store, f.provider), EventIndexReorganization);
  assert.deepEqual(f.store.tip, { number: 1, hash: blockHash(1) });
  assert.equal(f.store.appends.length, 1); assert.equal(f.store.appends[0].events.length, 1);
});

test('a block hash or transaction list changed during the log await cannot mutate the captured header into acceptance', async () => {
  for (const changeHash of [true, false]) {
    const f = fixture(1), original = f.headers.get(1)!;
    f.provider.getBlock = async number => f.headers.get(number) ?? null;
    f.provider.getLogs = async () => {
      if (changeHash) original.hash = hash(9999);
      else (original.transactions as string[])[0] = hash(9999);
      return [];
    };
    await refused(f, EventIndexReorganization);
  }
});

test('unavailable target blocks and throwing event queries are retryable without advancing that block', async () => {
  for (const missingBlock of [true, false]) {
    const f = fixture();
    if (missingBlock) f.headers.delete(1);
    else f.provider.getLogs = async () => { throw new Error('private upstream response'); };
    await refused(f, EventIndexEvidenceUnavailable);
  }
});

test('invalid canonical heights, parent metadata and transaction arrays cannot advance a checkpoint', async () => {
  const mutations: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.provider.getBlockNumber = async () => MAX_INDEXED_BLOCK + 1; },
    f => { f.provider.getBlockNumber = async () => -1; },
    f => { f.headers.get(1)!.number = 1.5; },
    f => { f.headers.get(1)!.parentHash = zeroHash; },
    f => { (f.headers.get(1)!.transactions as string[])[1] = transactionHash(1); },
    f => { f.headers.get(1)!.transactions = new Array<string>(1); },
    f => { f.headers.get(1)!.transactions = ['untrusted transaction']; }
  ];
  for (const mutate of mutations) { const f = fixture(1); mutate(f); await refused(f); }
});

test('removed, contradictory and noncanonical settlement log evidence rejects the whole block', async () => {
  const mutations: ((log: EventIndexLog) => void)[] = [
    log => { log.removed = true; },
    log => { log.removed = 'false'; },
    log => { delete log.removed; },
    log => { log.address = payee; },
    log => { log.blockNumber = 2; },
    log => { log.blockHash = hash(9999); },
    log => { log.transactionHash = hash(9999); },
    log => { log.transactionIndex = 1; },
    log => { log.transactionIndex = 0.5; },
    log => { log.index = Number.MAX_SAFE_INTEGER + 1; },
    log => { log.topics = log.topics.slice(0, 3); },
    log => { log.topics = [hash(9999), ...log.topics.slice(1)]; },
    log => { log.data += '00'; },
    log => { log.data = '0x' + '00'.repeat(96); }
  ];
  for (const mutate of mutations) {
    const f = fixture(1), log = event(1); mutate(log); f.logs.set(1, [log]); await refused(f);
  }
});

test('duplicate log indexes, backward transaction ordering and oversized responses reject without partial observations', async () => {
  for (const mode of ['duplicate', 'backward', 'oversized', 'sparse']) {
    const f = fixture(1);
    if (mode === 'duplicate') f.logs.set(1, [event(1, 2), event(1, 2, 1)]);
    else if (mode === 'backward') f.logs.set(1, [event(1, 2, 1), event(1, 3, 0)]);
    else if (mode === 'oversized') f.logs.set(1, new Array<EventIndexLog>(MAX_EVENTS_PER_BLOCK + 1));
    else f.logs.set(1, new Array<EventIndexLog>(1));
    await refused(f);
  }
});

test('provider-owned event objects cannot change captured fields during the canonical reread', async () => {
  const f = fixture(1), source = event(1, 2);
  let targetReads = 0;
  f.provider.getLogs = async () => [source];
  f.provider.getBlock = async number => {
    if (number === 1 && ++targetReads === 2) {
      source.data = '0x'; (source.topics as string[])[1] = zeroHash;
    }
    return structuredClone(f.headers.get(number) ?? null);
  };
  const report = await indexSettlementEvents(f.store, f.provider);
  assert.equal(report.indexedEvents, 1);
  const saved = f.store.appends[0].events[0];
  assert.equal(saved.amount, '1250000'); assert.notEqual(saved.data, source.data);
  assert.equal(saved.paymentId, hash(103));
});
