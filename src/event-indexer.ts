import {
  MAX_EVENTS_PER_BLOCK, MAX_INDEXED_BLOCK, SETTLEMENT_TOPIC, settlementInterface,
  normalizeIndexedBlock, normalizeObservationContext, normalizeObservedSettlement,
  type Checkpoint, type IndexedBlock, type ObservationContext, type ObservedSettlement
} from './event-observation.ts';

export interface EventIndexBlock {
  number: number;
  hash: string | null;
  parentHash: string;
  transactions: readonly string[];
}
export interface EventIndexLog {
  address: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  index: number;
  removed?: unknown;
  topics: readonly string[];
  data: string;
}
export interface EventIndexProvider {
  getNetwork(): Promise<{ chainId: bigint }>;
  getBlockNumber(): Promise<number>;
  getBlock(number: number): Promise<EventIndexBlock | null>;
  getLogs(filter: { address: string; topics: string[]; fromBlock: number; toBlock: number }): Promise<readonly EventIndexLog[]>;
}
export interface EventIndexStore {
  context(): ObservationContext;
  checkpoint(): Checkpoint | null;
  appendBlock(expectedTip: Checkpoint | null, header: IndexedBlock, events: readonly ObservedSettlement[]):
    { replay: boolean; checkpoint: Checkpoint };
}
export interface EventIndexReport {
  fromBlock: number;
  nextBlock: number;
  indexedBlocks: number;
  indexedEvents: number;
  confirmedHead: number | null;
  checkpoint: Checkpoint | null;
}

export class EventIndexEvidenceUnavailable extends Error {
  constructor() { super('Canonical event evidence is unavailable; retry without changing observations'); }
}
export class EventIndexEvidenceInvalid extends Error {
  constructor() { super('Canonical event evidence is invalid; observations were not advanced for this block'); }
}
export class EventIndexReorganization extends Error {
  constructor() { super('Indexed event history is no longer canonical; preserve observations for review'); }
}

const hashPattern = /^0x[0-9a-fA-F]{64}(?![\s\S])/;
function hash(value: unknown): string {
  if (typeof value !== 'string' || !hashPattern.test(value) || /^0x0{64}$/.test(value))
    throw new EventIndexEvidenceInvalid();
  return value.toLowerCase();
}
function height(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_INDEXED_BLOCK;
}
function checkpoint(value: Checkpoint | null, context: ObservationContext): Checkpoint | null {
  if (value === null) return null;
  if (typeof value !== 'object' || !height(value.number) || value.number < context.startBlock)
    throw new EventIndexEvidenceInvalid();
  return { number: value.number, hash: hash(value.hash) };
}
async function rpc<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch { throw new EventIndexEvidenceUnavailable(); }
}
interface CapturedBlock { header: IndexedBlock; transactions: string[] }
function captureBlock(block: EventIndexBlock | null, expected: number): CapturedBlock {
  if (block === null) throw new EventIndexEvidenceUnavailable();
  try {
    const header = normalizeIndexedBlock({ number: block.number, hash: block.hash!, parentHash: block.parentHash });
    if (header.number !== expected || !Array.isArray(block.transactions)) throw new EventIndexEvidenceInvalid();
    const transactions = Array.from(block.transactions, hash);
    if (new Set(transactions).size !== transactions.length) throw new EventIndexEvidenceInvalid();
    // Copy every field before the next await; provider-owned objects may change.
    return { header, transactions };
  } catch (error) {
    if (error instanceof EventIndexEvidenceUnavailable) throw error;
    throw new EventIndexEvidenceInvalid();
  }
}
function sameBlock(left: CapturedBlock, right: CapturedBlock): boolean {
  return left.header.number === right.header.number && left.header.hash === right.header.hash &&
    left.header.parentHash === right.header.parentHash &&
    JSON.stringify(left.transactions) === JSON.stringify(right.transactions);
}
function observations(logs: readonly EventIndexLog[], block: CapturedBlock, router: string): ObservedSettlement[] {
  if (!Array.isArray(logs) || logs.length > MAX_EVENTS_PER_BLOCK) throw new EventIndexEvidenceInvalid();
  const indexes = new Set<number>();
  const result = Array.from(logs, log => {
    try {
      if (log.removed !== false || typeof log.address !== 'string' || log.address.toLowerCase() !== router ||
        log.blockNumber !== block.header.number || hash(log.blockHash) !== block.header.hash ||
        !Number.isSafeInteger(log.transactionIndex) || log.transactionIndex < 0 ||
        log.transactionIndex >= block.transactions.length ||
        hash(log.transactionHash) !== block.transactions[log.transactionIndex] ||
        !Number.isSafeInteger(log.index) || log.index < 0 || indexes.has(log.index) ||
        !Array.isArray(log.topics) || log.topics.length !== 4 ||
        hash(log.topics[0]) !== SETTLEMENT_TOPIC.toLowerCase()) throw new EventIndexEvidenceInvalid();
      indexes.add(log.index);
      const decoded = settlementInterface.decodeEventLog('PaymentSettled', log.data, log.topics);
      return normalizeObservedSettlement({
        blockNumber: block.header.number, blockHash: block.header.hash,
        transactionHash: hash(log.transactionHash), transactionIndex: log.transactionIndex, logIndex: log.index,
        paymentId: decoded[0], payer: decoded[1], payee: decoded[2], token: decoded[3],
        amount: decoded[4].toString(), nonce: decoded[5].toString(), topics: [...log.topics], data: log.data
      });
    } catch { throw new EventIndexEvidenceInvalid(); }
  });
  result.sort((left, right) => left.logIndex - right.logIndex);
  for (let index = 1; index < result.length; index++) {
    if (result[index].transactionIndex < result[index - 1].transactionIndex) throw new EventIndexEvidenceInvalid();
  }
  return result;
}

/** One bounded pass over trusted RPC observations; it never rewinds or repairs history. */
export async function indexSettlementEvents(store: EventIndexStore, provider: EventIndexProvider,
  maxBlocks = 32): Promise<EventIndexReport> {
  if (!Number.isSafeInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > 64)
    throw new RangeError('Event index block budget must be an integer from 1 to 64');
  let context: ObservationContext;
  try { context = normalizeObservationContext(store.context()); }
  catch { throw new EventIndexEvidenceInvalid(); }
  let tip = checkpoint(store.checkpoint(), context);
  const fromBlock = tip === null ? context.startBlock : tip.number + 1;
  const network = await rpc(() => provider.getNetwork());
  if (!network || network.chainId !== BigInt(context.chainId)) throw new EventIndexEvidenceInvalid();
  const genesis = captureBlock(await rpc(() => provider.getBlock(0)), 0);
  if (genesis.header.hash !== context.genesisHash) throw new EventIndexEvidenceInvalid();

  // Check retained history even if the node has no new confirmed blocks.
  if (tip !== null) {
    const canonical = captureBlock(await rpc(() => provider.getBlock(tip!.number)), tip.number);
    if (canonical.header.hash !== tip.hash) throw new EventIndexReorganization();
  }
  const head = await rpc(() => provider.getBlockNumber());
  if (!height(head)) throw new EventIndexEvidenceInvalid();
  if (tip !== null && head < tip.number) throw new EventIndexReorganization();
  const horizon = head - context.confirmations + 1;
  if (tip !== null && horizon < tip.number) throw new EventIndexEvidenceUnavailable();
  const report: EventIndexReport = { fromBlock, nextBlock: fromBlock, indexedBlocks: 0,
    indexedEvents: 0, confirmedHead: horizon < 0 ? null : horizon, checkpoint: tip };
  while (report.indexedBlocks < maxBlocks && report.nextBlock <= horizon) {
    const number = report.nextBlock;
    const captured = captureBlock(await rpc(() => provider.getBlock(number)), number);
    if (tip !== null) {
      if (captured.header.parentHash !== tip.hash) throw new EventIndexReorganization();
    } else if (number > 0) {
      const previous = captureBlock(await rpc(() => provider.getBlock(number - 1)), number - 1);
      if (captured.header.parentHash !== previous.header.hash) throw new EventIndexReorganization();
    } else if (captured.header.hash !== context.genesisHash) throw new EventIndexReorganization();
    const logs = await rpc(() => provider.getLogs({ address: context.router,
      topics: [SETTLEMENT_TOPIC], fromBlock: number, toBlock: number }));
    const events = observations(logs, captured, context.router);
    // The initial head bounds the pass. Check confirmation depth again before writing.
    const freshHead = await rpc(() => provider.getBlockNumber());
    if (!height(freshHead)) throw new EventIndexEvidenceInvalid();
    const reread = captureBlock(await rpc(() => provider.getBlock(number)), number);
    if (!sameBlock(captured, reread)) throw new EventIndexReorganization();
    if (number > freshHead - context.confirmations + 1) throw new EventIndexEvidenceUnavailable();
    const committed = store.appendBlock(tip, captured.header, events);
    tip = checkpoint(committed.checkpoint, context);
    if (!tip || tip.number !== number || tip.hash !== captured.header.hash) throw new EventIndexEvidenceInvalid();
    report.indexedBlocks++; report.indexedEvents += events.length;
    report.nextBlock = number + 1; report.checkpoint = { ...tip };
  }
  return report;
}
