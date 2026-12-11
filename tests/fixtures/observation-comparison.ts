import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { type DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { bindDatabaseContext } from '../../src/database-context.ts';
import { EventObservationStore } from '../../src/event-index-store.ts';
import { settlementInterface, type IndexedBlock, type ObservationContext, type ObservedSettlement } from '../../src/event-observation.ts';
import { paymentKey, type Payment } from '../../src/payment.ts';
import { Store } from '../../src/store.ts';

export const comparisonProject = fileURLToPath(new URL('../../', import.meta.url));
const workRoot = resolve(comparisonProject, '../../work'), prefix = 'observation-comparison-';
export const hash = (byte: string) => '0x' + byte.repeat(32);
export const address = (byte: string) => '0x' + byte.repeat(20);
export const comparisonContext: ObservationContext = { chainId: 31337, genesisHash: hash('11'),
  router: address('22'), startBlock: 5, confirmations: 2 };
export const comparisonBlock: IndexedBlock = { number: 5, hash: hash('55'), parentHash: hash('44') };
export interface ComparisonFixtureOptions {
  context?: Partial<ObservationContext>;
  blocks?: IndexedBlock[];
  eventBlock?: number;
  event?: Partial<ObservedSettlement>;
  includeEvent?: boolean;
  extraEvent?: boolean;
  payment?: Partial<Payment>;
  review?: boolean;
}
export function comparisonEvent(block: IndexedBlock, payment: Payment, overrides: Partial<ObservedSettlement> = {}): ObservedSettlement {
  const event = { blockNumber: block.number, blockHash: block.hash, transactionHash: hash('aa'),
    transactionIndex: 0, logIndex: 0, paymentId: payment.paymentId, payer: payment.payer, payee: payment.payee,
    token: payment.token, amount: payment.amount, nonce: payment.nonce, topics: [] as string[], data: '', ...overrides };
  const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
    [event.paymentId, event.payer, event.payee, event.token, event.amount, event.nonce]);
  return { ...event, topics: encoded.topics, data: encoded.data };
}
export function databaseDigest(db: DatabaseSync) {
  const rows = (sql: string) => { const statement = db.prepare(sql); statement.setReadBigInts(true); return statement.all(); };
  const schema = rows('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
  const data = rows("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").map(row => {
    const name = String(row.name); return { name, rows: rows('SELECT * FROM "' + name.replaceAll('"', '""') + '"') };
  });
  return createHash('sha256').update(JSON.stringify({ schema, data }, (_, value) =>
    typeof value === 'bigint' ? { sqliteInteger: value.toString() } : value)).digest('hex');
}
export const totalChanges = (db: DatabaseSync) => db.prepare('SELECT total_changes() AS n').get()!.n;

export async function withComparisonFixture(run: (fixture: {
  directory: string; financialPath: string; observationPath: string; financial: Store; observations: EventObservationStore;
  payment: Payment; key: string; context: ObservationContext;
}) => void | Promise<void>, options: ComparisonFixtureOptions = {}) {
  mkdirSync(workRoot, { recursive: true }); const directory = mkdtempSync(join(workRoot, prefix));
  const financialPath = join(directory, 'financial.sqlite'), observationPath = join(directory, 'observations.sqlite');
  let financial: Store | undefined, observations: EventObservationStore | undefined, passed = false;
  try {
    financial = new Store(financialPath);
    bindDatabaseContext(financial.db, { chainId: comparisonContext.chainId, genesisHash: comparisonContext.genesisHash,
      router: comparisonContext.router, relayer: address('23') });
    const payment: Payment = { paymentId: hash('71'), payer: address('31'), payee: address('32'), token: address('33'),
      amount: '125000000', nonce: '0', deadline: '9999999999', ...options.payment };
    const key = paymentKey(payment);
    financial.accept(payment, 'unused-private-fingerprint-canary', '0x' + '12'.repeat(65));
    financial.broadcast(key, 'unused-private-raw-transaction-canary', hash('aa'));
    financial.finalize(key, comparisonBlock.number, comparisonBlock.hash);
    if (options.review) financial.setStatus(key, 'review', 'Retained review canary');
    const context = { ...comparisonContext, ...options.context };
    observations = new EventObservationStore(observationPath, context);
    let tip = observations.checkpoint();
    for (const block of options.blocks ?? [comparisonBlock]) {
      const events: ObservedSettlement[] = [];
      if (options.includeEvent !== false && block.number === (options.eventBlock ?? comparisonBlock.number))
        events.push(comparisonEvent(block, payment, options.event));
      if (options.extraEvent && block.number === (options.eventBlock ?? comparisonBlock.number))
        events.push(comparisonEvent(block, payment, { paymentId: hash('72'), nonce: '1', logIndex: 1 }));
      tip = observations.appendBlock(tip, block, events).checkpoint;
    }
    await run({ directory, financialPath, observationPath, financial, observations, payment, key, context }); passed = true;
  } finally {
    observations?.close(); financial?.close();
    if (passed) {
      const actual = realpathSync(directory);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.equal(dirname(resolve(directory)), workRoot);
      assert.ok(basename(actual).startsWith(prefix)); rmSync(actual, { recursive: true, force: true });
    }
  }
}
