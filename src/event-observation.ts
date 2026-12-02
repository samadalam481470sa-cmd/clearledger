import { getAddress, Interface, ZeroAddress, ZeroHash } from 'ethers';

export const MAX_INDEXED_BLOCK = Number.MAX_SAFE_INTEGER - 1;
export const MAX_EVENTS_PER_BLOCK = 10_000;
export const SETTLEMENT_EVENT = 'event PaymentSettled(bytes32 indexed paymentId,address indexed payer,address indexed payee,address token,uint256 amount,uint256 nonce)';
export const settlementInterface = new Interface([SETTLEMENT_EVENT]);
export const SETTLEMENT_TOPIC = settlementInterface.getEvent('PaymentSettled')!.topicHash;

export interface ObservationContext {
  chainId: number; genesisHash: string; router: string; startBlock: number; confirmations: number;
}
export interface Checkpoint { number: number; hash: string }
export interface IndexedBlock extends Checkpoint { parentHash: string }
export interface ObservedSettlement {
  blockNumber: number; blockHash: string; transactionHash: string;
  transactionIndex: number; logIndex: number;
  paymentId: string; payer: string; payee: string; token: string; amount: string; nonce: string;
  topics: readonly string[]; data: string;
}

function invalid(): never { throw new Error('Invalid event observation'); }
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}
function hash(value: unknown, nonzero = true): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}(?![\s\S])/.test(value)) invalid();
  const normalized = value.toLowerCase();
  if (nonzero && normalized === ZeroHash) invalid();
  return normalized;
}
function address(value: unknown): string {
  if (typeof value !== 'string') invalid();
  try {
    const normalized = getAddress(value).toLowerCase();
    if (normalized === ZeroAddress) invalid();
    return normalized;
  } catch { return invalid(); }
}
function uint(value: unknown, positive: boolean): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value)) invalid();
  const amount = BigInt(value);
  if (amount >= 2n ** 256n || (positive && amount === 0n)) invalid();
  return value;
}

/** Copy only the public identity that belongs to one observation database. */
export function normalizeObservationContext(value: unknown): ObservationContext {
  const input = record(value);
  return {
    chainId: integer(input.chainId, 1, Number.MAX_SAFE_INTEGER),
    genesisHash: hash(input.genesisHash), router: address(input.router),
    startBlock: integer(input.startBlock, 0, MAX_INDEXED_BLOCK),
    confirmations: integer(input.confirmations, 1, 1024)
  };
}

export function normalizeIndexedBlock(value: unknown): IndexedBlock {
  const input = record(value), number = integer(input.number, 0, MAX_INDEXED_BLOCK);
  const parentHash = hash(input.parentHash, number !== 0);
  if (number === 0 && parentHash !== ZeroHash) invalid();
  return { number, hash: hash(input.hash), parentHash };
}

/** Bind decoded fields to the complete canonical ABI bytes, without trusting object aliases. */
export function normalizeObservedSettlement(value: unknown): ObservedSettlement {
  const input = record(value);
  if (!Array.isArray(input.topics) || input.topics.length !== 4 ||
    typeof input.data !== 'string' || !/^0x[0-9a-fA-F]{192}(?![\s\S])/.test(input.data)) invalid();
  const result: ObservedSettlement = {
    blockNumber: integer(input.blockNumber, 0, MAX_INDEXED_BLOCK), blockHash: hash(input.blockHash),
    transactionHash: hash(input.transactionHash), transactionIndex: integer(input.transactionIndex, 0, Number.MAX_SAFE_INTEGER),
    logIndex: integer(input.logIndex, 0, Number.MAX_SAFE_INTEGER), paymentId: hash(input.paymentId),
    payer: address(input.payer), payee: address(input.payee), token: address(input.token),
    amount: uint(input.amount, true), nonce: uint(input.nonce, false),
    topics: input.topics.map(topic => hash(topic)), data: input.data.toLowerCase()
  };
  if (result.payer === result.payee) invalid();
  try {
    const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
      [result.paymentId, result.payer, result.payee, result.token, result.amount, result.nonce]);
    if (encoded.data.toLowerCase() !== result.data || encoded.topics.some((topic, index) =>
      topic.toLowerCase() !== result.topics[index])) invalid();
  } catch { return invalid(); }
  return result;
}
