import { isAbsolute } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  MAX_EVENTS_PER_BLOCK, MAX_INDEXED_BLOCK, normalizeIndexedBlock,
  normalizeObservationContext, normalizeObservedSettlement,
  type Checkpoint, type IndexedBlock, type ObservationContext, type ObservedSettlement
} from './event-observation.ts';

export type { Checkpoint, IndexedBlock, ObservationContext, ObservedSettlement } from './event-observation.ts';

export class EventObservationStoreError extends Error {
  constructor() { super('Event observation storage is invalid or unavailable'); }
}

const definitions = {
  observation_context: `CREATE TABLE observation_context (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL CHECK(version = 1),
    chain_id INTEGER NOT NULL CHECK(chain_id > 0 AND chain_id <= 9007199254740991),
    genesis_hash TEXT NOT NULL, router TEXT NOT NULL,
    start_block INTEGER NOT NULL CHECK(start_block >= 0 AND start_block <= 9007199254740990),
    confirmations INTEGER NOT NULL CHECK(confirmations > 0 AND confirmations <= 1024)
  ) STRICT`,
  observed_blocks: `CREATE TABLE observed_blocks (
    number INTEGER PRIMARY KEY CHECK(number >= 0 AND number <= 9007199254740990),
    hash TEXT NOT NULL UNIQUE, parent_hash TEXT NOT NULL,
    event_count INTEGER NOT NULL CHECK(event_count >= 0 AND event_count <= 10000),
    UNIQUE(number, hash)
  ) STRICT`,
  observed_events: `CREATE TABLE observed_events (
    block_number INTEGER NOT NULL, block_hash TEXT NOT NULL,
    transaction_hash TEXT NOT NULL, transaction_index INTEGER NOT NULL CHECK(transaction_index >= 0),
    log_index INTEGER NOT NULL CHECK(log_index >= 0), payment_id TEXT NOT NULL,
    payer TEXT NOT NULL, payee TEXT NOT NULL, token TEXT NOT NULL,
    amount TEXT NOT NULL, nonce TEXT NOT NULL, topics TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(block_number, log_index), UNIQUE(payer, payment_id),
    FOREIGN KEY(block_number, block_hash) REFERENCES observed_blocks(number, hash)
  ) STRICT`,
  observation_checkpoint: `CREATE TABLE observation_checkpoint (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), number INTEGER, hash TEXT,
    CHECK((number IS NULL AND hash IS NULL) OR (number IS NOT NULL AND hash IS NOT NULL)),
    FOREIGN KEY(number, hash) REFERENCES observed_blocks(number, hash)
  ) STRICT`
};
const canonicalSql = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const hash = (value: unknown): value is string => typeof value === 'string' &&
  /^0x[0-9a-f]{64}(?![\s\S])/.test(value) && value !== '0x' + '00'.repeat(32);

function integer(value: unknown, maximum = MAX_INDEXED_BLOCK): number {
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(maximum)) throw new EventObservationStoreError();
  return Number(value);
}
function tip(input: Checkpoint | null): Checkpoint | null {
  if (input === null) return null;
  if (!input || !Number.isSafeInteger(input.number) || input.number < 0 || input.number > MAX_INDEXED_BLOCK ||
    typeof input.hash !== 'string' || !hash(input.hash.toLowerCase())) throw new EventObservationStoreError();
  return { number: input.number, hash: input.hash.toLowerCase() };
}
function eventIdentity(event: ObservedSettlement) {
  return [event.blockNumber, event.blockHash, event.transactionHash, event.transactionIndex, event.logIndex,
    event.paymentId, event.payer, event.payee, event.token, event.amount, event.nonce, event.topics, event.data];
}

/** Append-only RPC observations; deliberately independent of the financial Store. */
export class EventObservationStore {
  readonly db: DatabaseSync;
  private readonly binding: ObservationContext;
  private closed = false;
  private unusable = false;

  constructor(path: string, context: ObservationContext) {
    try {
      this.binding = normalizeObservationContext(context);
      if (typeof path !== 'string' || (!isAbsolute(path) && path !== ':memory:')) throw new Error();
    } catch { throw new EventObservationStoreError(); }
    try { this.db = new DatabaseSync(path); }
    catch { throw new EventObservationStoreError(); }
    let began = false;
    try {
      // Recognition precedes DDL and persistent PRAGMAs, including on an accidental
      // financial database path. Repeat it under the initialization write lock.
      this.recognized();
      this.db.exec('BEGIN IMMEDIATE'); began = true;
      const empty = this.recognized();
      if (empty) {
        for (const sql of Object.values(definitions)) this.db.exec(sql);
        this.db.prepare(`INSERT INTO observation_context
          (singleton,version,chain_id,genesis_hash,router,start_block,confirmations) VALUES(1,1,?,?,?,?,?)`)
          .run(this.binding.chainId, this.binding.genesisHash, this.binding.router,
            this.binding.startBlock, this.binding.confirmations);
        this.db.prepare('INSERT INTO observation_checkpoint(singleton,number,hash) VALUES(1,NULL,NULL)').run();
      }
      this.context(); this.checkpoint();
      this.db.exec('COMMIT'); began = false;
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    } catch {
      if (began) { try { this.db.exec('ROLLBACK'); } catch { /* Keep the refusal diagnostic fixed. */ } }
      try { this.db.close(); } catch { /* Ownership remains with this failing constructor. */ }
      this.closed = true;
      throw new EventObservationStoreError();
    }
  }

  private assertOpen() {
    if (this.closed || this.unusable) throw new EventObservationStoreError();
  }
  private rows(sql: string, parameters: SQLInputValue[] = []): Record<string, unknown>[] {
    this.assertOpen();
    const statement = this.db.prepare(sql); statement.setReadBigInts(true);
    return statement.all(...parameters);
  }
  private recognized() {
    const objects = this.rows("SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name");
    if (objects.length === 0) {
      // A table-free database can still belong to another application or
      // migration. Refuse its markers before initialization changes anything.
      if (this.rows('PRAGMA application_id')[0].application_id !== 0n ||
        this.rows('PRAGMA user_version')[0].user_version !== 0n) throw new EventObservationStoreError();
      return true;
    }
    if (objects.length !== Object.keys(definitions).length || objects.some(row =>
      row.type !== 'table' || typeof row.name !== 'string' || !Object.hasOwn(definitions, row.name) ||
      typeof row.sql !== 'string' || canonicalSql(row.sql) !== canonicalSql(definitions[row.name as keyof typeof definitions])))
      throw new EventObservationStoreError();
    return false;
  }

  context(): ObservationContext {
    try {
      const rows = this.rows('SELECT * FROM observation_context');
      if (rows.length !== 1 || rows[0].singleton !== 1n || rows[0].version !== 1n) throw new Error();
      const row = rows[0];
      const value = normalizeObservationContext({ chainId: integer(row.chain_id, Number.MAX_SAFE_INTEGER),
        genesisHash: row.genesis_hash, router: row.router, startBlock: integer(row.start_block),
        confirmations: integer(row.confirmations, 1024) } as ObservationContext);
      if (value.genesisHash !== row.genesis_hash || value.router !== row.router || !equal(value, this.binding)) throw new Error();
      return { ...value };
    } catch { throw new EventObservationStoreError(); }
  }

  checkpoint(): Checkpoint | null {
    try {
      const context = this.context(), rows = this.rows('SELECT * FROM observation_checkpoint');
      if (rows.length !== 1 || rows[0].singleton !== 1n) throw new Error();
      const row = rows[0], latest = this.rows('SELECT number,hash FROM observed_blocks ORDER BY number DESC LIMIT 1')[0];
      if (row.number === null && row.hash === null) {
        if (latest || this.rows('SELECT 1 FROM observed_events LIMIT 1').length) throw new Error();
        return null;
      }
      const number = integer(row.number);
      if (number < context.startBlock || !hash(row.hash) || !latest || latest.number !== row.number || latest.hash !== row.hash)
        throw new Error();
      return { number, hash: row.hash };
    } catch { throw new EventObservationStoreError(); }
  }

  eventsForBlock(number: number): ObservedSettlement[] {
    try {
      this.context();
      if (!Number.isSafeInteger(number) || number < 0 || number > MAX_INDEXED_BLOCK) throw new Error();
      return this.rows('SELECT * FROM observed_events WHERE block_number=? ORDER BY log_index', [number]).map(row =>
        normalizeObservedSettlement({ blockNumber: integer(row.block_number), blockHash: row.block_hash,
          transactionHash: row.transaction_hash, transactionIndex: integer(row.transaction_index, Number.MAX_SAFE_INTEGER),
          logIndex: integer(row.log_index, Number.MAX_SAFE_INTEGER), paymentId: row.payment_id,
          payer: row.payer, payee: row.payee, token: row.token, amount: row.amount, nonce: row.nonce,
          topics: JSON.parse(String(row.topics)), data: row.data } as ObservedSettlement));
    } catch { throw new EventObservationStoreError(); }
  }

  appendBlock(expectedTip: Checkpoint | null, header: IndexedBlock, completeEvents: readonly ObservedSettlement[]):
    { replay: boolean; checkpoint: Checkpoint } {
    let began = false;
    try {
      this.assertOpen();
      const expected = tip(expectedTip), block = normalizeIndexedBlock(header);
      if (!Array.isArray(completeEvents) || completeEvents.length > MAX_EVENTS_PER_BLOCK) throw new Error();
      const events = completeEvents.map(normalizeObservedSettlement);
      const positions = new Map<number, string>(), transactions = new Map<string, number>();
      events.forEach((event, index) => {
        if (event.blockNumber !== block.number || event.blockHash !== block.hash ||
          (index > 0 && (event.logIndex <= events[index - 1].logIndex || event.transactionIndex < events[index - 1].transactionIndex)) ||
          (positions.has(event.transactionIndex) && positions.get(event.transactionIndex) !== event.transactionHash) ||
          (transactions.has(event.transactionHash) && transactions.get(event.transactionHash) !== event.transactionIndex)) throw new Error();
        positions.set(event.transactionIndex, event.transactionHash); transactions.set(event.transactionHash, event.transactionIndex);
      });
      this.db.exec('BEGIN IMMEDIATE'); began = true;
      const context = this.context(), current = this.checkpoint();
      if (!equal(current, expected)) throw new Error();
      const existing = this.rows('SELECT * FROM observed_blocks WHERE number=?', [block.number])[0];
      if (existing) {
        if (existing.hash !== block.hash || existing.parent_hash !== block.parentHash ||
          integer(existing.event_count, MAX_EVENTS_PER_BLOCK) !== events.length ||
          !equal(this.eventsForBlock(block.number).map(eventIdentity), events.map(eventIdentity))) throw new Error();
        this.db.exec('COMMIT'); began = false;
        return { replay: true, checkpoint: { ...current! } };
      }
      const next = current === null ? context.startBlock : current.number + 1;
      if (block.number !== next || (current !== null && block.parentHash !== current.hash) ||
        (block.number === 0 && (block.hash !== context.genesisHash || block.parentHash !== '0x' + '00'.repeat(32)))) throw new Error();
      this.db.prepare('INSERT INTO observed_blocks(number,hash,parent_hash,event_count) VALUES(?,?,?,?)')
        .run(block.number, block.hash, block.parentHash, events.length);
      const insert = this.db.prepare(`INSERT INTO observed_events
        (block_number,block_hash,transaction_hash,transaction_index,log_index,payment_id,payer,payee,token,amount,nonce,topics,data)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const event of events) insert.run(event.blockNumber, event.blockHash, event.transactionHash,
        event.transactionIndex, event.logIndex, event.paymentId, event.payer, event.payee, event.token,
        event.amount, event.nonce, JSON.stringify(event.topics), event.data);
      const changed = this.db.prepare('UPDATE observation_checkpoint SET number=?,hash=? WHERE singleton=1').run(block.number, block.hash).changes;
      if (BigInt(changed) !== 1n) throw new Error();
      this.db.exec('COMMIT'); began = false;
      return { replay: false, checkpoint: { number: block.number, hash: block.hash } };
    } catch {
      if (began) {
        try { this.db.exec('ROLLBACK'); }
        catch { this.unusable = true; }
      }
      throw new EventObservationStoreError();
    }
  }

  close() {
    if (this.closed) return;
    try { this.db.close(); this.closed = true; }
    catch { throw new EventObservationStoreError(); }
  }
}
