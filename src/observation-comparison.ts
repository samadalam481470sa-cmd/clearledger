import { realpathSync, statSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { getAddress, ZeroAddress, ZeroHash } from 'ethers';
import { readDatabaseContext } from './database-context.ts';
import { readObservationRecord } from './event-index-store.ts';
import { MAX_INDEXED_BLOCK, type ObservedSettlement } from './event-observation.ts';
import { paymentKey, paymentSchema } from './payment.ts';

export class ObservationComparisonError extends Error {
  constructor() { super('Stored journal and observation comparison is unavailable or invalid'); }
}
export type ObservationComparisonOutcome = 'match' | 'contradiction' | 'not-observed-in-recorded-block' |
  'outside-boundary' | 'no-recorded-block';
export const MAX_COMPARISON_BATCH_RECORDS = 10;
type Position = 'no-checkpoint' | 'before-start' | 'after-checkpoint' | 'within-boundary';
interface PublicSettlement {
  paymentId: string; payer: string; payee: string; token: string; amount: string; nonce: string;
  transactionHash: string; blockNumber: number; blockHash: string;
}
export interface ObservationComparisonReport {
  version: 1;
  scope: 'stored-public-evidence';
  outcome: ObservationComparisonOutcome;
  recordId: string;
  paymentStatus: 'settled' | 'review';
  context: { chainId: number; genesisHash: string; router: string };
  boundary: { startBlock: number; confirmations: number; checkpoint: { number: number; hash: string } | null; position: Position };
  recordedBlock: { number: number; hash: string; parentHash: string; eventCount: number } | null;
  journal: PublicSettlement;
  observation: (PublicSettlement & { transactionIndex: number; logIndex: number }) | null;
  differences: (keyof PublicSettlement)[];
}
export interface ObservationComparisonBatchReport {
  version: 1;
  scope: 'stored-public-evidence';
  mode: 'batch';
  recordCount: number;
  outcomeCounts: Record<ObservationComparisonOutcome, number>;
  records: ObservationComparisonReport[];
}

const shapes = {
  payments: [
    ['id', 'TEXT', 0, 1], ['fingerprint', 'TEXT', 1, 0], ['payload', 'TEXT', 1, 0],
    ['signature', 'TEXT', 1, 0], ['status', 'TEXT', 1, 0], ['raw_tx', 'TEXT', 0, 0],
    ['tx_hash', 'TEXT', 0, 0], ['block_number', 'INTEGER', 0, 0], ['block_hash', 'TEXT', 0, 0],
    ['error', 'TEXT', 0, 0], ['created_at', 'TEXT', 1, 0], ['updated_at', 'TEXT', 1, 0]
  ],
  journals: [
    ['payment_id', 'TEXT', 0, 1], ['token', 'TEXT', 1, 0], ['debit_account', 'TEXT', 1, 0],
    ['credit_account', 'TEXT', 1, 0], ['amount', 'TEXT', 1, 0], ['tx_hash', 'TEXT', 1, 0],
    ['block_number', 'INTEGER', 1, 0], ['block_hash', 'TEXT', 1, 0]
  ],
  deployment_context: [
    ['singleton', 'INTEGER', 0, 1], ['version', 'INTEGER', 1, 0], ['chain_id', 'INTEGER', 1, 0],
    ['genesis_hash', 'TEXT', 1, 0], ['router', 'TEXT', 1, 0], ['relayer', 'TEXT', 1, 0]
  ]
} as const;
function rows(db: DatabaseSync, sql: string, values: SQLInputValue[] = []) {
  const query = db.prepare(sql); query.setReadBigInts(true); return query.all(...values);
}
function financialSchema(db: DatabaseSync) {
  for (const [name, expected] of Object.entries(shapes)) {
    const objects = rows(db, 'SELECT type,sql FROM sqlite_schema WHERE name=? LIMIT 2', [name]);
    if (objects.length !== 1 || objects[0].type !== 'table' || typeof objects[0].sql !== 'string' ||
      !/^CREATE TABLE\b/i.test(objects[0].sql)) throw new ObservationComparisonError();
    // Names are the fixed contract above, never interpolated from arguments.
    const columns = rows(db, 'PRAGMA table_xinfo("' + name + '")');
    if (columns.length !== expected.length || columns.some((column, index) => {
      const [columnName, type, notNull, primary] = expected[index];
      return column.name !== columnName || column.type !== type || column.notnull !== BigInt(notNull) ||
        column.pk !== BigInt(primary) || column.hidden !== 0n;
    })) throw new ObservationComparisonError();
  }
}
function recordKey(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{40}:0x[0-9a-f]{64}(?![\s\S])/.test(value))
    throw new ObservationComparisonError();
  return value;
}
function batchKeys(values: readonly string[]): string[] {
  try {
    if (!Array.isArray(values)) throw new ObservationComparisonError();
    const count = values.length;
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_COMPARISON_BATCH_RECORDS)
      throw new ObservationComparisonError();
    const keys: string[] = [], seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      if (!Object.hasOwn(values, index)) throw new ObservationComparisonError();
      const key = recordKey(values[index]);
      if (seen.has(key)) throw new ObservationComparisonError();
      seen.add(key); keys.push(key);
    }
    return keys;
  } catch { throw new ObservationComparisonError(); }
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}(?![\s\S])/.test(value) || value.toLowerCase() === ZeroHash)
    throw new ObservationComparisonError();
  return value.toLowerCase();
}
function address(value: unknown): string {
  if (typeof value !== 'string') throw new ObservationComparisonError();
  const normalized = getAddress(value).toLowerCase();
  if (normalized === ZeroAddress) throw new ObservationComparisonError();
  return normalized;
}
function blockNumber(value: unknown): number {
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(MAX_INDEXED_BLOCK)) throw new ObservationComparisonError();
  return Number(value);
}
function publicObservation(event: ObservedSettlement): PublicSettlement & { transactionIndex: number; logIndex: number } {
  return { paymentId: event.paymentId, payer: event.payer, payee: event.payee, token: event.token,
    amount: event.amount, nonce: event.nonce, transactionHash: event.transactionHash, blockNumber: event.blockNumber,
    blockHash: event.blockHash, transactionIndex: event.transactionIndex, logIndex: event.logIndex };
}

/** Compare public saved evidence in two caller-owned snapshots; it never resolves a review or validates the chain. */
export function compareObservationRecord(financial: DatabaseSync, observations: DatabaseSync, inputKey: string): ObservationComparisonReport {
  try {
    const key = recordKey(inputKey);
    if (!financial.isTransaction || !observations.isTransaction) throw new ObservationComparisonError();
    financialSchema(financial);
    const context = readDatabaseContext(financial);
    // Do not read archived signatures, raw transactions or fingerprints.
    const payments = rows(financial, `SELECT id,CASE WHEN length(payload)<=4096 THEN payload ELSE NULL END AS payload,
      status,tx_hash,block_number,block_hash FROM payments WHERE id=? LIMIT 2`, [key]);
    const journals = rows(financial, `SELECT payment_id,token,debit_account,credit_account,amount,tx_hash,block_number,block_hash
      FROM journals WHERE payment_id=? LIMIT 2`, [key]);
    if (payments.length !== 1 || journals.length !== 1) throw new ObservationComparisonError();
    const saved = payments[0], posted = journals[0];
    if (saved.id !== key || posted.payment_id !== key || typeof saved.payload !== 'string' ||
      (saved.status !== 'settled' && saved.status !== 'review')) throw new ObservationComparisonError();
    const payment = paymentSchema.parse(JSON.parse(saved.payload));
    if (paymentKey(payment) !== key) throw new ObservationComparisonError();
    const journal: PublicSettlement = {
      paymentId: payment.paymentId, payer: address(posted.debit_account), payee: address(posted.credit_account),
      token: address(posted.token), amount: String(posted.amount), nonce: payment.nonce,
      transactionHash: hash(posted.tx_hash), blockNumber: blockNumber(posted.block_number), blockHash: hash(posted.block_hash)
    };
    if (typeof posted.amount !== 'string' || journal.payer !== payment.payer.toLowerCase() ||
      journal.payee !== payment.payee.toLowerCase() || journal.token !== payment.token.toLowerCase() ||
      journal.amount !== payment.amount || journal.transactionHash !== hash(saved.tx_hash) ||
      journal.blockNumber !== blockNumber(saved.block_number) || journal.blockHash !== hash(saved.block_hash))
      throw new ObservationComparisonError();
    const read = readObservationRecord(observations, { payer: journal.payer, paymentId: journal.paymentId }, journal.blockNumber);
    if (context.chainId !== read.context.chainId || context.genesisHash !== read.context.genesisHash ||
      context.router.toLowerCase() !== read.context.router) throw new ObservationComparisonError();
    const position: Position = read.checkpoint === null ? 'no-checkpoint' : journal.blockNumber < read.context.startBlock
      ? 'before-start' : journal.blockNumber > read.checkpoint.number ? 'after-checkpoint' : 'within-boundary';
    const observation = read.observation === null ? null : publicObservation(read.observation);
    const differences = observation === null ? [] : (Object.keys(journal) as (keyof PublicSettlement)[])
      .filter(field => journal[field] !== observation[field]);
    let outcome: ObservationComparisonOutcome;
    if (observation !== null) outcome = differences.length ? 'contradiction' : 'match';
    else if (position !== 'within-boundary') outcome = 'outside-boundary';
    else if (read.recordedBlock === null) outcome = 'no-recorded-block';
    else if (journal.blockHash !== read.recordedBlock.header.hash) { outcome = 'contradiction'; differences.push('blockHash'); }
    else outcome = 'not-observed-in-recorded-block';
    return { version: 1, scope: 'stored-public-evidence', outcome, recordId: key, paymentStatus: saved.status,
      context: { chainId: context.chainId, genesisHash: context.genesisHash, router: context.router.toLowerCase() },
      boundary: { startBlock: read.context.startBlock, confirmations: read.context.confirmations, checkpoint: read.checkpoint, position },
      recordedBlock: read.recordedBlock === null ? null : { ...read.recordedBlock.header, eventCount: read.recordedBlock.eventCount },
      journal, observation, differences };
  } catch { throw new ObservationComparisonError(); }
}

/** Compare bounded records in caller-owned snapshots without changing transaction ownership. */
export function compareObservationRecords(financial: DatabaseSync, observations: DatabaseSync,
  inputKeys: readonly string[]): ObservationComparisonBatchReport {
  const keys = batchKeys(inputKeys);
  const outcomeCounts: Record<ObservationComparisonOutcome, number> = { match: 0, contradiction: 0,
    'not-observed-in-recorded-block': 0, 'outside-boundary': 0, 'no-recorded-block': 0 };
  const records = keys.map(key => compareObservationRecord(financial, observations, key));
  for (const report of records) outcomeCounts[report.outcome]++;
  return { version: 1, scope: 'stored-public-evidence', mode: 'batch', recordCount: records.length, outcomeCounts, records };
}

/** Explicit existing files only. Each read transaction is coherent; the pair is not a joint atomic snapshot. */
function withObservationFiles<T>(financialPath: string, observationPath: string,
  compare: (financial: DatabaseSync, observations: DatabaseSync) => T): T {
  let financial: DatabaseSync | undefined, observations: DatabaseSync | undefined, report: T | undefined;
  let failed = false;
  try {
    if (!financialPath?.trim() || !observationPath?.trim() || financialPath.includes('\0') || observationPath.includes('\0')) throw new Error();
    const financialFile = realpathSync(financialPath), observationFile = realpathSync(observationPath);
    const first = statSync(financialFile, { bigint: true }), second = statSync(observationFile, { bigint: true });
    if (!first.isFile() || !second.isFile() || (first.dev === second.dev && first.ino === second.ino) ||
      (process.platform === 'win32' ? financialFile.toLowerCase() === observationFile.toLowerCase() : financialFile === observationFile)) throw new Error();
    financial = new DatabaseSync(financialFile, { readOnly: true });
    observations = new DatabaseSync(observationFile, { readOnly: true });
    financial.exec('BEGIN'); observations.exec('BEGIN');
    report = compare(financial, observations);
    financial.exec('COMMIT'); observations.exec('COMMIT');
  } catch { failed = true; }
  finally {
    for (const db of [observations, financial]) if (db !== undefined) {
      try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { failed = true; }
      try { db.close(); } catch { failed = true; }
    }
  }
  if (failed || report === undefined) throw new ObservationComparisonError();
  return report;
}

export function compareObservationFiles(financialPath: string, observationPath: string, inputKey: string): ObservationComparisonReport {
  const key = recordKey(inputKey);
  return withObservationFiles(financialPath, observationPath, (financial, observations) =>
    compareObservationRecord(financial, observations, key));
}

export function compareObservationBatchFiles(financialPath: string, observationPath: string,
  inputKeys: readonly string[]): ObservationComparisonBatchReport {
  const keys = batchKeys(inputKeys);
  return withObservationFiles(financialPath, observationPath, (financial, observations) =>
    compareObservationRecords(financial, observations, keys));
}
