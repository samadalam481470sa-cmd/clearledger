import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ContractFactory, Wallet, id, keccak256, parseEther, parseUnits, Transaction, type JsonRpcProvider } from 'ethers';
import { createRpcProvider } from '../src/rpc.ts';
import { deploy } from '../src/chain.ts';
import { Store, type RecordRow } from '../src/store.ts';
import { PaymentService } from '../src/service.ts';
import { paymentTypes } from '../src/payment.ts';
import { bindDatabaseContext } from '../src/database-context.ts';
import { acquireDatabaseOwnership, DatabaseOwnershipError } from '../src/database-ownership.ts';
import { EventObservationStore, type Checkpoint, type ObservationContext, type ObservedSettlement } from '../src/event-index-store.ts';
import { settlementInterface, SETTLEMENT_TOPIC } from '../src/event-observation.ts';
import { type EventIndexReport } from '../src/event-indexer.ts';
import { compile } from './compile.ts';
import { observeHalted, QuorumObservationError } from './quorum-observation.ts';
import { compileTestWallet } from '../tests/fixtures/compile-wallet.ts';
import { startCli, type CliHandle } from '../tests/fixtures/cli-server.ts';
import { createMinedReceiptGateProxy } from '../tests/fixtures/mined-receipt-gate.ts';
import { startEventIndexer, stopEventIndexer, type IndexerCliHandle } from '../tests/fixtures/event-indexer-cli.ts';
import { startObservationComparison, stopObservationComparison, type ComparisonCliHandle } from '../tests/fixtures/observation-comparison-cli.ts';
import type { ObservationComparisonReport, ObservationComparisonBatchReport } from '../src/observation-comparison.ts';

const CHAIN_ID = 20261024;
const COMPOSE_FILE = resolve('network/compose.yaml');
const PROJECT_NAME = 'clearledger-dev';
const PORTS = [8545, 8546, 8547, 8548];
const POLL_MS = 1000;
const TOTAL_BUDGET_MS = 10 * 60 * 1000;

interface Agreement { height: number; hash: string; heads: number[] }
interface GeneratedAddresses { chainId: number; deployer: string; validators: string[] }
class AcceptanceFailure extends Error {}
type StoppableValidator = 'validator3' | 'validator4';
interface LedgerSnapshot {
  row: RecordRow;
  payments: Record<string, unknown>[];
  journals: Record<string, unknown>[];
  audit: Record<string, unknown>[];
  sequence: Record<string, unknown>[];
  context: Record<string, unknown>[];
  schema: Record<string, unknown>[];
}
interface FinalizationWitness {
  pid: number;
  boundary: string;
  transactionOpen: boolean;
  payment: Pick<RecordRow, 'id' | 'status' | 'tx_hash' | 'block_number' | 'block_hash' | 'error'>;
  journal: Record<string, unknown>;
  counts: { journals: number; audit: number; targetSettledAudits: number;
    targetAcceptedAudits: number; targetPreparedAudits: number };
}
interface ObservationSnapshot {
  checkpoint: Checkpoint | null;
  blocks: { number: number; hash: string; parentHash: string; eventCount: number }[];
  events: ObservedSettlement[];
}
type ObservedPayment = Pick<ObservedSettlement, 'paymentId' | 'payer' | 'payee' | 'token' | 'amount' | 'nonce'>;

function sameEvidence(actual: unknown, expected: unknown, label: string) {
  // Never attach persisted signatures or signed bytes to an assertion error.
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), label);
}

function ledgerSnapshot(db: DatabaseSync, paymentId: string): LedgerSnapshot {
  // One read transaction observes a committed logical checkpoint across every table.
  db.exec('BEGIN');
  try {
    const rows = (sql: string) => db.prepare(sql).all().map(item => ({ ...item }));
    const payments = rows('SELECT * FROM payments ORDER BY rowid');
    const row = payments.find(item => item.id === paymentId) as unknown as RecordRow | undefined;
    assert.ok(row, 'Checkpoint payment is unavailable');
    const snapshot = { row, payments, journals: rows('SELECT * FROM journals ORDER BY rowid'),
      audit: rows('SELECT * FROM audit ORDER BY sequence'),
      sequence: rows('SELECT * FROM sqlite_sequence ORDER BY name'),
      context: rows('SELECT * FROM deployment_context ORDER BY singleton'),
      schema: rows('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name') };
    db.exec('COMMIT');
    return snapshot;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function observationSnapshot(path: string, context: ObservationContext): ObservationSnapshot {
  // The CLI has closed its connection. Reopen the production store to verify persistence.
  const observations = new EventObservationStore(path, context);
  try {
    sameEvidence(observations.context(), context, 'Observer deployment context must survive reopen');
    const blocks = observations.db.prepare('SELECT number,hash,parent_hash,event_count FROM observed_blocks ORDER BY number')
      .all().map(row => ({ number: Number(row.number), hash: String(row.hash),
        parentHash: String(row.parent_hash), eventCount: Number(row.event_count) }));
    const events = blocks.flatMap(block => observations.eventsForBlock(block.number));
    const count = observations.db.prepare('SELECT COUNT(*) AS count FROM observed_events').get()!.count;
    assert.equal(Number(count), events.length, 'Global observation count must include every persisted event');
    assert.equal(blocks.reduce((sum, block) => sum + block.eventCount, 0), events.length,
      'Persisted block event counts must cover the global observation set');
    return { checkpoint: observations.checkpoint(), blocks, events };
  } finally { observations.close(); }
}

/** Logical evidence only; no writable Store is opened around a read-only command. */
function readOnlyDatabaseSnapshot(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  const encode = (value: unknown) => JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? { sqliteInteger: item.toString() } : item);
  const rows = (sql: string) => {
    const query = db.prepare(sql); query.setReadBigInts(true); return query.all();
  };
  try {
    db.exec('BEGIN');
    const schema = rows('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
    const data = rows("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").map(table => {
      const name = String(table.name), quoted = '"' + name.replaceAll('"', '""') + '"';
      return { name, rows: rows('SELECT * FROM ' + quoted).map(encode).sort() };
    });
    const markers = { application: rows('PRAGMA application_id'), version: rows('PRAGMA user_version') };
    db.exec('COMMIT');
    return createHash('sha256').update(encode({ schema, data, markers })).digest('hex');
  } catch (error) {
    if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* Keep the original fixed acceptance failure. */ } }
    throw error;
  } finally { db.close(); }
}

function eventIndexReport(handle: IndexerCliHandle): EventIndexReport {
  assert.ok(handle.closed && !handle.output.spawnFailed && !handle.output.overflow,
    'Observer must close successfully without a startup or output-limit failure');
  const lines = handle.output.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, 'Observer must emit one public JSON report');
  const report = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.ok(report && !Array.isArray(report) && report.result === 'indexed', 'Observer public report is invalid');
  sameEvidence(Object.keys(report).sort(), ['result', 'fromBlock', 'nextBlock', 'indexedBlocks', 'indexedEvents',
    'confirmedHead', 'checkpoint'].sort(), 'Observer report must contain only public indexing results');
  for (const key of ['fromBlock', 'nextBlock', 'indexedBlocks', 'indexedEvents', 'confirmedHead'] as const)
    assert.ok(typeof report[key] === 'number' && Number.isSafeInteger(report[key]) && report[key] >= 0,
      'Observer report heights and counts must be nonnegative integers');
  assert.ok(report.checkpoint && typeof report.checkpoint === 'object' && !Array.isArray(report.checkpoint),
    'Observer report must retain a checkpoint');
  const checkpoint = report.checkpoint as Record<string, unknown>;
  assert.ok(Number.isSafeInteger(checkpoint.number) && Number(checkpoint.number) >= 0 &&
    typeof checkpoint.hash === 'string' && /^0x[0-9a-f]{64}$/.test(checkpoint.hash),
  'Observer checkpoint identity must be public and complete');
  sameEvidence(Object.keys(checkpoint).sort(), ['hash', 'number'], 'Observer checkpoint must contain only its public identity');
  // Select fields instead of forwarding any unvalidated child output to CI logs.
  return { fromBlock: Number(report.fromBlock), nextBlock: Number(report.nextBlock),
    indexedBlocks: Number(report.indexedBlocks), indexedEvents: Number(report.indexedEvents),
    confirmedHead: Number(report.confirmedHead), checkpoint: { number: Number(checkpoint.number), hash: checkpoint.hash } };
}

function sameValidatorSet(actual: unknown, expected: string[]): boolean {
  if (!Array.isArray(actual) || actual.some(value => typeof value !== 'string')) return false;
  const normalized = actual.map(value => value.toLowerCase()).sort();
  return normalized.length === 4 && new Set(normalized).size === 4 &&
    normalized.join(',') === expected.map(value => value.toLowerCase()).sort().join(',');
}

async function compose(command: 'stop' | 'start', service: StoppableValidator) {
  // Restrict fault injection to these two services in this task's development project.
  await new Promise<void>((resolveCommand, reject) => {
    execFile('docker', ['compose', '-p', PROJECT_NAME, '-f', COMPOSE_FILE, command, service],
      { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, error => {
        if (error) reject(new Error('Docker Compose ' + command + ' ' + service + ' failed'));
        else resolveCommand();
      });
  });
}

/** Real-network acceptance only. This is never executed by the unit-test command. */
export async function verifyNetwork() {
  const started = Date.now();
  const deadline = started + TOTAL_BUDGET_MS;
  let phase = 'configuration';
  const possiblyStopped = new Set<StoppableValidator>();
  let lastProbeLog = 0;
  // Keep acceptance data in a new task-owned directory, separate from generated keys.
  const ledgerDirectory = mkdtempSync(join(resolve('network/generated'), 'acceptance-ledger-'));
  const ledgerPath = join(ledgerDirectory, 'journal.sqlite');
  const observationPath = join(ledgerDirectory, 'settlement-observations.sqlite');
  let store = new Store(ledgerPath), storeOpen = true;
  const providers = PORTS.map(port => createRpcProvider('http://127.0.0.1:' + port, 3000));
  const cliHandles: CliHandle[] = [];
  const closedCliHandles = new Set<CliHandle>();
  const indexerHandles: IndexerCliHandle[] = [];
  const comparisonHandles: ComparisonCliHandle[] = [];
  const comparisonReaders: DatabaseSync[] = [];
  let observer: DatabaseSync | undefined;
  let receiptProxy: Awaited<ReturnType<typeof createMinedReceiptGateProxy>> | undefined;

  function closeStore() {
    if (storeOpen) { store.close(); storeOpen = false; }
  }
  function closeObserver() {
    if (observer) { observer.close(); observer = undefined; }
  }
  function registerCli(handle: CliHandle) {
    cliHandles.push(handle);
    void handle.exited.then(() => { closedCliHandles.add(handle); });
  }
  function requireLiveCli(handle: CliHandle) {
    if (closedCliHandles.has(handle) || handle.child.exitCode !== null || handle.child.signalCode !== null)
      throw new AcceptanceFailure('RPC CLI exited before completing recovery');
  }
  function requireCliOwnership() {
    let unexpected: ReturnType<typeof acquireDatabaseOwnership>;
    try { unexpected = acquireDatabaseOwnership(ledgerPath); }
    catch (error) {
      assert.ok(error instanceof DatabaseOwnershipError);
      assert.equal(error.message, 'Database is already owned by another ClearLedger RPC process');
      return;
    }
    unexpected.release();
    assert.fail('A live RPC CLI must retain database ownership');
  }
  function requireReleasedOwnership() {
    const ownership = acquireDatabaseOwnership(ledgerPath);
    ownership.release();
  }
  async function cliRequest<T>(handle: CliHandle, path: '/api/overview' | '/api/reconcile', method = 'GET'): Promise<T> {
    requireLiveCli(handle);
    const response = await fetch(handle.url + path, { method,
      headers: { Authorization: 'Bearer ' + handle.apiKey }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, 'Authenticated RPC CLI request must succeed');
    const result = await response.json() as T;
    requireLiveCli(handle);
    return result;
  }
  async function verifyCliConfiguration(handle: CliHandle, routerAddress: string) {
    const overview = await cliRequest<{ mode: string; chainId: number; router: string; confirmations: number;
      block: { number: number; hash: string } | null }>(handle, '/api/overview');
    assert.equal(overview.mode, 'rpc');
    assert.equal(overview.chainId, CHAIN_ID);
    assert.equal(overview.confirmations, 2);
    assert.equal(overview.router, routerAddress);
    assert.ok(overview.block?.hash && overview.block.number > 0, 'RPC CLI must serve a ready chain overview');
  }

  async function bounded<T>(label: string, operation: () => Promise<T>, timeoutMs: number): Promise<T> {
    const remaining = Math.min(timeoutMs, deadline - Date.now());
    if (remaining <= 0) throw new Error(label + ' exceeded acceptance time budget');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label + ' timed out')), remaining);
        })
      ]);
    } finally { clearTimeout(timer); }
  }

  async function poll<T>(label: string, probe: () => Promise<T | undefined>, timeoutMs = 90000): Promise<T> {
    const until = Math.min(Date.now() + timeoutMs, deadline);
    while (Date.now() < until) {
      try {
        const result = await bounded(label, probe, until - Date.now());
        if (result !== undefined) return result;
      } catch (error) {
        if (error instanceof AcceptanceFailure) throw error;
        if (Date.now() - lastProbeLog >= 10000) {
          lastProbeLog = Date.now();
          const detail = error as { code?: string; shortMessage?: string };
          console.log(JSON.stringify({ check: 'rpc-wait', phase: label,
            code: detail.code ?? 'unknown', reason: detail.shortMessage ?? 'RPC not ready' }));
        }
        // Startup, stopped peers, and temporary RPC failures are expected while polling.
      }
      const pause = Math.min(POLL_MS, until - Date.now());
      if (pause > 0) await new Promise(resolvePause => setTimeout(resolvePause, pause));
    }
    throw new Error(label + ' did not satisfy acceptance conditions within the timeout');
  }

  async function agreement(active: JsonRpcProvider[], validators: string[]): Promise<Agreement | undefined> {
    const networks = await Promise.all(active.map(provider => provider.getNetwork()));
    if (networks.some(network => network.chainId !== BigInt(CHAIN_ID))) return undefined;
    const heads = await Promise.all(active.map(provider => provider.getBlockNumber()));
    const height = Math.min(...heads);
    // Height zero proves only that genesis loaded; close head heights prove peer catch-up.
    if (height < 1 || Math.max(...heads) - height > 2) return undefined;
    const tag = '0x' + height.toString(16);
    const [blocks, memberships] = await Promise.all([
      Promise.all(active.map(provider => provider.getBlock(height))),
      Promise.all(active.map(provider => provider.send('qbft_getValidatorsByBlockNumber', [tag])))
    ]);
    const hash = blocks[0]?.hash;
    if (Date.now() - lastProbeLog >= 10000) {
      lastProbeLog = Date.now();
      console.log(JSON.stringify({ check: 'agreement-probe', heads,
        hashes: blocks.map(block => block?.hash), memberships }));
    }
    if (!hash || blocks.some(block => !block || block.hash !== hash) ||
      memberships.some(members => !sameValidatorSet(members, validators))) return undefined;
    return { height, hash, heads };
  }

  async function quietPair(label: string, validators: string[]): Promise<Agreement> {
    let quiet: { height: number; hash: string; since: number } | undefined;
    return poll(label, async () => {
      try {
        const sample = await agreement(providers.slice(0, 2), validators);
        if (!sample || sample.heads.some(height => height !== sample.height)) { quiet = undefined; return; }
        if (!quiet || quiet.height !== sample.height || quiet.hash !== sample.hash)
          quiet = { height: sample.height, hash: sample.hash, since: Date.now() };
        return Date.now() - quiet.since >= 8000 ? sample : undefined;
      } catch (error) { quiet = undefined; throw error; }
    }, 45000);
  }

  try {
    const generated = JSON.parse(readFileSync('network/generated/addresses.json', 'utf8')) as GeneratedAddresses;
    assert.equal(generated.chainId, CHAIN_ID, 'Generated chain ID mismatch');
    assert.equal(new Set(generated.validators.map(value => value.toLowerCase())).size, 4,
      'Four distinct generated validators are required');
    compile();

    phase = 'four-validator agreement';
    const initial = await poll(phase, () => agreement(providers, generated.validators));
    console.log(JSON.stringify({ check: 'four-validator-agreement', chainId: CHAIN_ID, ...initial }));

    phase = 'test-account funding and contract deployment';
    const provider = providers[0];
    const admin = new Wallet(readFileSync('network/generated/deployer.key', 'utf8').trim(), provider);
    assert.equal(admin.address.toLowerCase(), generated.deployer.toLowerCase(), 'Generated deployer mismatch');
    const [relayer, payer, payee] = Array.from({ length: 3 }, () => new Wallet(Wallet.createRandom().privateKey, provider));
    const { token, router } = await bounded(phase, async () => {
      for (const account of [relayer, payer, payee]) {
        await (await admin.sendTransaction({ to: account.address, value: parseEther('10') })).wait();
      }
      return await deploy(provider, admin, relayer, payer, payee);
    }, 150000);

    phase = 'signed demo settlement';
    const routerAddress = await router.getAddress();
    const genesis = await bounded('deployment genesis binding', () => provider.getBlock(0), 10000);
    assert.ok(genesis?.hash && genesis.number === 0, 'Deployment genesis is unavailable');
    bindDatabaseContext(store.db, { chainId: CHAIN_ID, genesisHash: genesis.hash,
      router: routerAddress, relayer: relayer.address });
    let service = new PaymentService(store, provider, relayer, router, CHAIN_ID, routerAddress, 2);
    const latest = await bounded(phase, () => provider.getBlock('latest'), 10000);
    assert.ok(latest, 'Latest block is unavailable');
    const amount = parseUnits('125', 6);
    const payment = {
      paymentId: id(randomBytes(24).toString('hex')), payer: payer.address, payee: payee.address,
      token: await token.getAddress(), amount: amount.toString(), nonce: '0',
      deadline: String(latest.timestamp + 3600)
    };
    const signature = await payer.signTypedData(service.signingDomain, paymentTypes, payment);
    const accepted = await bounded(phase, () => service.accept({ payment, signature }), 10000);
    const settled = await poll(phase, async () => {
      await service.tick();
      const row = store.get(accepted.row.id)!;
      if (row.status === 'failed' || row.status === 'review')
        throw new AcceptanceFailure('Demo payment entered ' + row.status + ' state');
      return row.status === 'settled' ? row : undefined;
    }, 60000);
    assert.equal(await token.balanceOf(payee.address), amount, 'Recipient balance mismatch');
    assert.equal(await router.nonces(payer.address), 1n, 'Payer nonce mismatch');
    assert.equal(store.journals().length, 1, 'Exactly one transfer journal is required');
    assert.deepEqual((await bounded('receipt reconciliation', () => service.reconcile(), 10000)).exceptions, []);
    console.log(JSON.stringify({ check: 'signed-settlement', settledBaseUnits: amount.toString(),
      journalEntries: 1, transactionHash: settled.tx_hash, block: settled.block_number }));

    phase = 'one-validator failure';
    possiblyStopped.add('validator4');
    await bounded(phase, () => compose('stop', 'validator4'), 30000);
    const stopHeight = await bounded(phase, () => provider.getBlockNumber(), 10000);
    const progressedHeight = await poll(phase, async () => {
      const height = await provider.getBlockNumber();
      return height >= stopHeight + 2 ? height : undefined;
    });
    const surviving = await poll('three surviving validators agree', () => agreement(providers.slice(0, 3), generated.validators));
    console.log(JSON.stringify({ check: 'one-validator-failure', stoppedService: 'validator4',
      fromHeight: stopHeight, progressedHeight, survivingAgreement: surviving.height }));

    phase = 'two-validator stop and in-flight block drain';
    possiblyStopped.add('validator3');
    await bounded(phase, () => compose('stop', 'validator3'), 30000);
    const pair = providers.slice(0, 2);
    const baseline = await quietPair(phase, generated.validators);

    phase = 'pending payment without quorum';
    const laterAmount = parseUnits('37.5', 6);
    const laterBlock = await bounded(phase, () => provider.getBlock('latest'), 10000);
    assert.ok(laterBlock, 'Latest block is unavailable');
    const laterPayment = { ...payment, paymentId: id(randomBytes(24).toString('hex')),
      amount: laterAmount.toString(), nonce: '1', deadline: String(laterBlock.timestamp + 3600) };
    const laterSignature = await payer.signTypedData(service.signingDomain, paymentTypes, laterPayment);
    const laterAccepted = await bounded(phase, () => service.accept({ payment: laterPayment, signature: laterSignature }), 10000);
    assert.equal(laterAccepted.row.status, 'queued', 'Parent must hand off an undispatched payment');
    assert.equal(laterAccepted.row.raw_tx, null);
    assert.equal(laterAccepted.row.tx_hash, null);
    const beforeWorker = ledgerSnapshot(store.db, laterAccepted.row.id);
    const relayerNonceBeforeCrash = await bounded(phase,
      () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
    closeStore();

    phase = 'autonomous RPC CLI reservation and broadcast without quorum';
    receiptProxy = await createMinedReceiptGateProxy('http://127.0.0.1:' + PORTS[0]);
    const cliOptions = { db: ledgerPath, rpc: receiptProxy.url, key: relayer.privateKey,
      router: routerAddress, chainId: CHAIN_ID, confirmations: 2, onSpawn: registerCli };
    const writer = await bounded(phase, () => startCli(cliOptions), 25000);
    const writerPid = writer.child.pid;
    assert.ok(writerPid && writerPid !== process.pid, 'RPC writer must run in a distinct process');
    await bounded('writer RPC CLI configuration and readiness', () => verifyCliConfiguration(writer, routerAddress), 10000);
    requireCliOwnership();
    // Store constructors mutate schema and PRAGMAs, so observe every CLI lifetime natively read-only.
    observer = new DatabaseSync(ledgerPath, { readOnly: true });
    const dispatched = await poll(phase, async () => {
      requireLiveCli(writer);
      const snapshot = ledgerSnapshot(observer!, laterAccepted.row.id);
      if (snapshot.row.status === 'failed' || snapshot.row.status === 'review')
        throw new AcceptanceFailure('RPC writer payment entered ' + snapshot.row.status + ' state');
      return snapshot.row.status === 'broadcast' && snapshot.row.raw_tx && snapshot.row.tx_hash ? snapshot : undefined;
    }, 30000);
    assert.ok(dispatched.row.raw_tx && dispatched.row.tx_hash, 'RPC CLI must persist a native reservation');
    const pendingHash = dispatched.row.tx_hash, pendingRaw = dispatched.row.raw_tx;
    assert.equal(keccak256(pendingRaw), pendingHash);
    const archivedTransaction = Transaction.from(pendingRaw);
    assert.equal(archivedTransaction.chainId, BigInt(CHAIN_ID));
    assert.equal(archivedTransaction.nonce, relayerNonceBeforeCrash);
    await poll('both live nodes accepted the pending transaction', async () => {
      requireLiveCli(writer);
      const transactions = await Promise.all(pair.map(node => node.getTransaction(pendingHash)));
      if (transactions.some(transaction => !transaction)) return;
      assert.ok(transactions.every(transaction => transaction!.hash === pendingHash && transaction!.blockNumber === null),
        'Quorum-loss transaction must be pending on both live nodes');
      return true;
    }, 20000);
    // This is an observed committed checkpoint, not an acknowledgement from a fixture worker.
    const checkpoint = ledgerSnapshot(observer, laterAccepted.row.id);
    assert.deepEqual(checkpoint, dispatched, 'No-quorum dispatch must leave the committed reservation unchanged');
    assert.deepEqual(checkpoint.journals, beforeWorker.journals, 'Dispatch must retain the first settlement journal');
    assert.deepEqual(checkpoint.payments.filter(row => row.id !== laterAccepted.row.id),
      beforeWorker.payments.filter(row => row.id !== laterAccepted.row.id));
    assert.deepEqual(checkpoint.context, beforeWorker.context, 'RPC startup must retain the deployment binding');

    phase = 'forced RPC writer termination and autonomous CLI restart';
    requireLiveCli(writer);
    requireCliOwnership();
    await bounded('RPC writer SIGKILL and confirmed close', () => writer.kill(), 6000);
    const writerExit = await writer.exited;
    assert.equal(writerExit.signal, 'SIGKILL', 'RPC writer must terminate without its shutdown path');
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), checkpoint,
      'Writer termination must preserve every payment, journal, audit, sequence and deployment-context row');
    requireReleasedOwnership();
    const restarted = await bounded(phase, () => startCli({ ...cliOptions, apiKey: writer.apiKey }), 25000);
    const restartedPid = restarted.child.pid;
    assert.ok(restartedPid && restartedPid !== writerPid && restartedPid !== process.pid,
      'Recovery must use a new RPC CLI process');
    await bounded('restarted RPC CLI configuration and readiness',
      () => verifyCliConfiguration(restarted, routerAddress), 10000);
    requireCliOwnership();
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), checkpoint,
      'CLI restart without quorum must retain the complete committed checkpoint');

    async function observeOriginalReservation(handle: CliHandle) {
      requireLiveCli(handle);
      const sample = await agreement(pair, generated.validators);
      if (!sample) throw new AcceptanceFailure('Surviving RPC nodes do not agree');
      const [receipts, transactions, balance, nonce, nativeNonce] = await Promise.all([
        Promise.all(pair.map(node => node.getTransactionReceipt(pendingHash))),
        Promise.all(pair.map(node => node.getTransaction(pendingHash))),
        token.balanceOf(payee.address), router.nonces(payer.address),
        provider.getTransactionCount(relayer.address, 'latest')
      ]);
      assert.ok(receipts.every(receipt => receipt === null), 'No-quorum transaction unexpectedly has a receipt');
      assert.ok(transactions.every(transaction => transaction?.hash === pendingHash && transaction.blockNumber === null),
        'The original transaction must remain pending on both live nodes');
      assert.deepEqual(ledgerSnapshot(observer!, laterAccepted.row.id), checkpoint,
        'Autonomous CLI quorum loss changed the reservation, journals, audit, sequence or deployment context');
      assert.equal(balance, amount, 'Recipient balance changed without quorum');
      assert.equal(nonce, 1n, 'Payer nonce changed without quorum');
      assert.equal(nativeNonce, relayerNonceBeforeCrash, 'Relayer consumed a native nonce without quorum');
      return sample;
    }
    phase = 'two-validator quorum observation';
    const halted = await bounded(phase,
      () => observeHalted(() => observeOriginalReservation(restarted), baseline), 45000);
    console.log(JSON.stringify({ check: 'two-validator-quorum-loss', stoppedServices: ['validator3', 'validator4'],
      height: halted.height, hash: halted.hash, observedMs: halted.elapsedMs, observations: halted.observations,
      pendingTransactionHash: pendingHash, journalEntries: 1 }));

    phase = 'second forced RPC CLI termination while quorum remains lost';
    requireLiveCli(restarted);
    requireCliOwnership();
    const secondCheckpoint = ledgerSnapshot(observer, laterAccepted.row.id);
    assert.deepEqual(secondCheckpoint, checkpoint, 'The first restarted CLI must retain the original complete checkpoint');
    await bounded('second RPC CLI SIGKILL and confirmed close', () => restarted.kill(), 6000);
    const restartedExit = await restarted.exited;
    assert.equal(restartedExit.signal, 'SIGKILL', 'The second fault must skip the restarted CLI shutdown path');
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), secondCheckpoint,
      'The second forced close must retain every payment, journal, audit, sequence, context and schema row');
    requireReleasedOwnership();

    phase = 'second autonomous CLI restart without quorum';
    const recovery = await bounded(phase, () => startCli({ ...cliOptions, apiKey: writer.apiKey }), 25000);
    const recoveryPid = recovery.child.pid;
    assert.ok(recoveryPid && recoveryPid !== process.pid && new Set([writerPid, restartedPid, recoveryPid]).size === 3,
      'Repeated crash recovery must use three distinct RPC CLI processes');
    await bounded('second restarted RPC CLI configuration and readiness',
      () => verifyCliConfiguration(recovery, routerAddress), 10000);
    requireCliOwnership();
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), secondCheckpoint,
      'The third CLI startup must retain the original reservation and complete deployment-bound checkpoint');
    phase = 'two-validator quorum observation after second CLI crash';
    const repeatedlyHalted = await bounded(phase,
      () => observeHalted(() => observeOriginalReservation(recovery), baseline), 45000);
    requireLiveCli(recovery);
    requireCliOwnership();
    console.log(JSON.stringify({ check: 'rpc-cli-repeated-crash', writerPid, firstRestartPid: restartedPid, recoveryPid,
      forcedCrashCount: 2, faultExitSignals: [writerExit.signal, restartedExit.signal],
      stoppedServices: ['validator3', 'validator4'], height: repeatedlyHalted.height, hash: repeatedlyHalted.hash,
      firstHoldObservedMs: halted.elapsedMs, secondHoldObservedMs: repeatedlyHalted.elapsedMs,
      firstHoldObservations: halted.observations, secondHoldObservations: repeatedlyHalted.observations,
      checkpointRetained: true, deploymentContextRetained: true, ownershipVerified: true,
      chainId: CHAIN_ID, confirmations: 2, originalReservation: true, transactionHash: pendingHash, journalEntries: 1 }));

    // Arm before restoring quorum: no successful original receipt may reach
    // the third CLI, including retries after its own HTTP exchange timeouts.
    const inclusionGate = receiptProxy.hold(pendingHash);
    phase = 'restore three-validator quorum';
    await bounded(phase, () => compose('start', 'validator3'), 30000);
    possiblyStopped.delete('validator3');
    const restored = await poll(phase, async () => {
      const sample = await agreement(providers.slice(0, 3), generated.validators);
      return sample && sample.height >= baseline.height + 2 ? sample : undefined;
    }, 300000);
    console.log(JSON.stringify({ check: 'quorum-restoration', ...restored }));

    phase = 'prove canonical inclusion while the receipt gate retains the original broadcast';
    const inclusionProofDeadline = Math.min(Date.now() + 30000, deadline);
    await bounded('first successful original receipt held from the CLI', () => inclusionGate.entered,
      inclusionProofDeadline - Date.now());
    const included = await poll(phase, async () => {
      requireLiveCli(recovery);
      const [sample, receipts] = await Promise.all([
        agreement(providers.slice(0, 3), generated.validators),
        Promise.all(pair.map(node => node.getTransactionReceipt(pendingHash)))
      ]);
      const receipt = receipts[0];
      if (!sample || !receipt || receipt.status !== 1 || sample.height < receipt.blockNumber + 1 ||
        receipts.some(item => !item || item.status !== 1 || item.hash !== pendingHash ||
          item.blockNumber !== receipt.blockNumber || item.blockHash !== receipt.blockHash)) return;
      const blocks = await Promise.all(pair.map(node => node.getBlock(receipt.blockNumber)));
      if (blocks.some(block => !block || block.number !== receipt.blockNumber || block.hash !== receipt.blockHash ||
        block.transactions[receipt.index] !== pendingHash || block.transactions.filter(hash => hash === pendingHash).length !== 1)) return;
      const [balance, payerNonce, nativeNonce] = await Promise.all([
        token.balanceOf(payee.address), router.nonces(payer.address),
        provider.getTransactionCount(relayer.address, 'latest')
      ]);
      assert.equal(balance, amount + laterAmount, 'The included transfer must already affect the recipient');
      assert.equal(payerNonce, 2n, 'The included transfer must consume its payer authorization');
      assert.equal(nativeNonce, relayerNonceBeforeCrash + 1, 'Inclusion must consume exactly the original native nonce');
      assert.deepEqual(ledgerSnapshot(observer!, laterAccepted.row.id), checkpoint,
        'Withheld receipt evidence must leave the complete original broadcast checkpoint unchanged');
      const held = inclusionGate.stats();
      assert.equal(held.released, false); assert.equal(held.delivered, 0);
      if (held.matched < 1 || held.live < 1) return;
      return { block: receipt.blockNumber, blockHash: receipt.blockHash, commonHead: sample.height,
        confirmationDepth: sample.height - receipt.blockNumber + 1, nativeNonce };
    }, inclusionProofDeadline - Date.now());

    phase = 'third forced CLI termination after inclusion and before journaling';
    requireLiveCli(recovery); requireCliOwnership();
    const includedCheckpoint = ledgerSnapshot(observer, laterAccepted.row.id);
    assert.deepEqual(includedCheckpoint, checkpoint);
    const localSettledAuditsAtCrash = includedCheckpoint.audit.filter(event =>
      event.payment_id === laterAccepted.row.id && event.action === 'settled').length;
    assert.equal(includedCheckpoint.row.status, 'broadcast'); assert.equal(includedCheckpoint.journals.length, 1);
    assert.equal(localSettledAuditsAtCrash, 0);
    const gateAtCrash = inclusionGate.stats();
    assert.ok(gateAtCrash.matched >= 1 && gateAtCrash.live >= 1, 'A successful original receipt must still be live behind the gate');
    assert.equal(gateAtCrash.released, false); assert.equal(gateAtCrash.delivered, 0);
    await bounded('included-before-journal RPC CLI SIGKILL and confirmed close', () => recovery.kill(), 6000);
    const inclusionExit = await recovery.exited;
    assert.equal(inclusionExit.signal, 'SIGKILL', 'The third fault must skip the inclusion-stage CLI shutdown path');
    requireReleasedOwnership();
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), includedCheckpoint,
      'Confirmed inclusion-stage close must retain the original unjournaled checkpoint');
    await poll('held receipt clients closed with the inclusion-stage CLI', async () =>
      inclusionGate.stats().live === 0 ? true : undefined, 5000);
    assert.equal(inclusionGate.stats().delivered, 0);

    phase = 'fourth RPC CLI startup with finalization commit gate';
    const finalizationCheckpointPath = join(ledgerDirectory, 'finalize-gate-checkpoint.json');
    writeFileSync(join(ledgerDirectory, 'finalize-gate-target.json'),
      JSON.stringify({ paymentId: laterAccepted.row.id }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const finalizing = await bounded(phase, () => startCli({ ...cliOptions, apiKey: writer.apiKey,
      preload: new URL('../tests/fixtures/finalize-commit-gate.js', import.meta.url).href,
      readiness: 'listener' }), 25000);
    const finalizationPid = finalizing.child.pid;
    assert.ok(finalizationPid && finalizationPid !== process.pid &&
      new Set([writerPid, restartedPid, recoveryPid, finalizationPid]).size === 4,
      'Finalization fault must use a fourth distinct non-parent RPC CLI process');
    // The bound listener is observed without issuing RPC-backed health requests:
    // ethers may batch them with the intentionally withheld successful receipt.
    requireLiveCli(finalizing); requireCliOwnership();
    sameEvidence(ledgerSnapshot(observer, laterAccepted.row.id), checkpoint,
      'The fourth CLI must retain the exact committed broadcast checkpoint before receipts are released');
    assert.equal(existsSync(finalizationCheckpointPath), false, 'Finalization must wait for receipt evidence');
    assert.equal(inclusionGate.stats().released, false); assert.equal(inclusionGate.stats().delivered, 0);
    inclusionGate.release();

    phase = 'observe fourth RPC CLI immediately before finalization COMMIT';
    const finalizationWitness = await poll(phase, async () => {
      requireLiveCli(finalizing);
      if (!existsSync(finalizationCheckpointPath)) return;
      const marker = lstatSync(finalizationCheckpointPath);
      assert.ok(marker.isFile() && !marker.isSymbolicLink() && marker.size <= 8192,
        'Finalization checkpoint must be a bounded regular file in the owned ledger directory');
      try { return JSON.parse(readFileSync(finalizationCheckpointPath, 'utf8')) as FinalizationWitness; }
      catch { throw new AcceptanceFailure('Finalization checkpoint could not be read'); }
    }, 30000);
    assert.equal(finalizationWitness.pid, finalizationPid);
    assert.equal(finalizationWitness.boundary, 'before-finalization-commit');
    assert.equal(finalizationWitness.transactionOpen, true);
    sameEvidence(finalizationWitness.payment, { id: laterAccepted.row.id, status: 'settled', tx_hash: pendingHash,
      block_number: included.block, block_hash: included.blockHash, error: null },
    'The child must witness its uncommitted original settled payment');
    const expectedLaterJournal = { payment_id: laterAccepted.row.id, token: laterPayment.token,
      debit_account: laterPayment.payer, credit_account: laterPayment.payee,
      amount: laterAmount.toString(), tx_hash: pendingHash, block_number: included.block, block_hash: included.blockHash };
    sameEvidence(finalizationWitness.journal, expectedLaterJournal,
      'The child must witness its complete uncommitted original settlement journal');
    sameEvidence(finalizationWitness.counts, { journals: 2, audit: 6, targetSettledAudits: 1,
      targetAcceptedAudits: 1, targetPreparedAudits: 1 },
    'The child must witness exactly one uncommitted target settlement audit');
    requireLiveCli(finalizing); requireCliOwnership();
    // A fresh independent reader must see only committed data, including the
    // original audit sequence. The suspended child cannot serve HTTP requests.
    closeObserver(); observer = new DatabaseSync(ledgerPath, { readOnly: true });
    sameEvidence(ledgerSnapshot(observer, laterAccepted.row.id), checkpoint,
      'The parent reader must not see the open finalization transaction');
    assert.equal(checkpoint.journals.length, 1); assert.equal(checkpoint.audit.length, 5);
    sameEvidence(checkpoint.sequence, [{ name: 'audit', seq: 5 }], 'The committed audit sequence must remain five');
    assert.equal(await token.balanceOf(payee.address), amount + laterAmount);
    assert.equal(await router.nonces(payer.address), 2n);
    assert.equal(await provider.getTransactionCount(relayer.address, 'latest'), relayerNonceBeforeCrash + 1);

    phase = 'fourth forced RPC CLI termination before finalization COMMIT';
    await bounded('pre-COMMIT RPC CLI SIGKILL and confirmed close', () => finalizing.kill(), 6000);
    const finalizationExit = await finalizing.exited;
    assert.equal(finalizationExit.signal, 'SIGKILL', 'The fourth fault must interrupt the open finalization transaction');
    assert.ok(closedCliHandles.has(finalizing), 'The finalization child close must precede database reopening');
    requireReleasedOwnership();
    closeObserver(); observer = new DatabaseSync(ledgerPath, { readOnly: true });
    sameEvidence(ledgerSnapshot(observer, laterAccepted.row.id), checkpoint,
      'Confirmed pre-COMMIT termination must roll back the payment, journal, audit and sequence before restart');

    phase = 'fifth normal RPC CLI startup after finalization rollback';
    const finalRecovery = await bounded(phase, () => startCli({ ...cliOptions, apiKey: writer.apiKey }), 25000);
    const finalRecoveryPid = finalRecovery.child.pid;
    assert.ok(finalRecoveryPid && finalRecoveryPid !== process.pid &&
      new Set([writerPid, restartedPid, recoveryPid, finalizationPid, finalRecoveryPid]).size === 5,
      'Finalization recovery must use five distinct non-parent RPC CLI processes');
    await bounded('final recovery RPC CLI configuration and readiness',
      () => verifyCliConfiguration(finalRecovery, routerAddress), 10000);
    requireCliOwnership();
    // With the gate released, this CLI can legitimately settle before ready is
    // observed. Require the original evidence/context without assuming broadcast.
    const finalStartup = ledgerSnapshot(observer, laterAccepted.row.id);
    assert.deepEqual(finalStartup.context, checkpoint.context);
    assert.equal(finalStartup.row.tx_hash, pendingHash); assert.equal(finalStartup.row.raw_tx, pendingRaw);

    phase = 'settle original included transaction after the fourth forced CLI crash';
    const laterSettled = await poll(phase, async () => {
      requireLiveCli(finalRecovery);
      const row = ledgerSnapshot(observer!, laterAccepted.row.id).row;
      if (row.status === 'failed' || row.status === 'review')
        throw new AcceptanceFailure('Recovered payment entered ' + row.status + ' state');
      return row.status === 'settled' ? row : undefined;
    }, 60000);
    assert.equal(laterSettled.tx_hash, pendingHash, 'Recovery must settle the original transaction');
    assert.equal(laterSettled.raw_tx, pendingRaw, 'Recovery must retain original signed bytes');
    assert.equal(await token.balanceOf(payee.address), amount + laterAmount, 'Recovered transfer balance mismatch');
    assert.equal(await router.nonces(payer.address), 2n, 'Recovered payer nonce mismatch');
    const recoveredReconciliation = await bounded('RPC CLI recovered receipt reconciliation',
      () => cliRequest<{ checked: number; exceptions: unknown[] }>(finalRecovery, '/api/reconcile', 'POST'), 15000);
    assert.equal(recoveredReconciliation.checked, 2);
    assert.deepEqual(recoveredReconciliation.exceptions, []);
    const relayerNonceAfterCrash = await bounded(phase,
      () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
    assert.equal(relayerNonceAfterCrash, relayerNonceBeforeCrash + 1, 'Crash recovery must consume exactly one native nonce');
    const recoveredCheckpoint = ledgerSnapshot(observer, laterAccepted.row.id);
    assert.equal(recoveredCheckpoint.journals.length, 2, 'Recovered payment must add exactly one journal');
    assert.equal(recoveredCheckpoint.audit.length, 6, 'Recovery must commit exactly six audit records');
    sameEvidence(recoveredCheckpoint.sequence, [{ name: 'audit', seq: 6 }],
      'Interrupted finalization must not consume an audit sequence');
    sameEvidence(recoveredCheckpoint.audit.map(event => event.sequence), [1, 2, 3, 4, 5, 6],
      'Recovered audit sequence must remain contiguous');
    sameEvidence(recoveredCheckpoint.journals.find(journal => journal.payment_id === laterAccepted.row.id), expectedLaterJournal,
      'Recovery must commit the original canonical journal once');
    assert.equal(recoveredCheckpoint.audit.filter(event => event.payment_id === laterAccepted.row.id && event.action === 'settled').length, 1);
    assert.deepEqual(recoveredCheckpoint.context, checkpoint.context);
    assert.deepEqual(recoveredCheckpoint.schema, checkpoint.schema);
    assert.deepEqual(recoveredCheckpoint.payments.filter(row => row.id !== laterAccepted.row.id),
      checkpoint.payments.filter(row => row.id !== laterAccepted.row.id));
    assert.deepEqual(recoveredCheckpoint.journals.filter(row => row.payment_id !== laterAccepted.row.id), checkpoint.journals);
    assert.equal(recoveredCheckpoint.audit.length, checkpoint.audit.length + 1);
    assert.deepEqual(recoveredCheckpoint.audit.slice(0, checkpoint.audit.length), checkpoint.audit);
    assert.deepEqual({ ...recoveredCheckpoint.row, status: checkpoint.row.status, updated_at: checkpoint.row.updated_at,
      block_number: checkpoint.row.block_number, block_hash: checkpoint.row.block_hash }, checkpoint.row,
      'Only settlement status, timestamp and inclusion metadata may change the original payment evidence');
    requireLiveCli(finalRecovery);
    requireCliOwnership();
    await bounded('verified final recovery RPC CLI cleanup stop and confirmed close', () => finalRecovery.kill(), 6000);
    const recoveryExit = await finalRecovery.exited;
    assert.equal(recoveryExit.signal, 'SIGKILL');
    assert.deepEqual(ledgerSnapshot(observer, laterAccepted.row.id), recoveredCheckpoint);
    closeObserver();
    requireReleasedOwnership();
    // Resume manual wallet acceptance only after all five actual CLI writers have closed.
    assert.equal(cliHandles.length, 5, 'Acceptance must use exactly five registered RPC CLI lifetimes');
    assert.ok(cliHandles.every(handle => closedCliHandles.has(handle)), 'Parent must not reopen beside a live CLI');
    store = new Store(ledgerPath); storeOpen = true;
    service = new PaymentService(store, provider, relayer, router, CHAIN_ID, routerAddress, 2);
    assert.deepEqual(ledgerSnapshot(store.db, laterAccepted.row.id), recoveredCheckpoint,
      'Parent reopen must retain the autonomous CLI recovery checkpoint');
    console.log(JSON.stringify({ check: 'rpc-cli-inclusion-crash', writerPid, firstRestartPid: restartedPid,
      inclusionPid: recoveryPid, finalizationPid, recoveryPid: finalRecoveryPid, faultNumber: 3,
      forcedCrashCount: 4, inclusionExitSignal: inclusionExit.signal,
      receiptBlock: included.block, receiptBlockHash: included.blockHash, commonHead: included.commonHead,
      confirmationDepth: included.confirmationDepth, directPeerReceipts: pair.length,
      gateMatchedAtCrash: gateAtCrash.matched, gateLiveAtCrash: gateAtCrash.live,
      gateDeliveredAtCrash: gateAtCrash.delivered, gateReleasedAtCrash: gateAtCrash.released,
      onchainPayeeBaseUnits: (amount + laterAmount).toString(), onchainPayerNonce: 2,
      nativeNonceAtInclusion: included.nativeNonce, localStatusAtCrash: includedCheckpoint.row.status,
      localJournalEntriesAtCrash: includedCheckpoint.journals.length, localSettledAuditsAtCrash,
      originalReservation: true, transactionHash: pendingHash, checkpointRetainedAfterClose: true,
      journalEntriesAfterRecovery: 2, settledAudits: 1, reconciliationChecked: recoveredReconciliation.checked,
      reconciliationExceptions: recoveredReconciliation.exceptions.length }));
    console.log(JSON.stringify({ check: 'rpc-cli-finalization-crash', writerPid, firstRestartPid: restartedPid,
      inclusionPid: recoveryPid, finalizationPid, recoveryPid: finalRecoveryPid, faultNumber: 4, forcedCrashCount: 4,
      finalizationExitSignal: finalizationExit.signal, boundary: finalizationWitness.boundary,
      transactionOpenAtCrash: finalizationWitness.transactionOpen,
      childJournalEntriesAtCrash: finalizationWitness.counts.journals, childAuditEntriesAtCrash: finalizationWitness.counts.audit,
      childTargetSettledAuditsAtCrash: finalizationWitness.counts.targetSettledAudits,
      readerJournalEntriesAtCrash: checkpoint.journals.length, readerAuditEntriesAtCrash: checkpoint.audit.length,
      startupReadiness: 'bound-listener', checkpointRetainedBeforeReceiptRelease: true, rollbackVerifiedBeforeRestart: true,
      ownershipVerified: true, ownershipReleasedAfterClose: true, originalReservation: true, transactionHash: pendingHash,
      onchainPayeeBaseUnits: (amount + laterAmount).toString(), onchainPayerNonce: 2,
      nativeNonceBefore: relayerNonceBeforeCrash, nativeNonceAfter: relayerNonceAfterCrash,
      journalEntriesAfterRecovery: 2, auditEntriesAfterRecovery: 6, settledAudits: 1,
      reconciliationChecked: recoveredReconciliation.checked, reconciliationExceptions: recoveredReconciliation.exceptions.length }));
    console.log(JSON.stringify({ check: 'rpc-cli-crash-recovery', fileBacked: true,
      writerPid, firstRestartPid: restartedPid, inclusionPid: recoveryPid, finalizationPid,
      recoveryPid: finalRecoveryPid, forcedCrashCount: 4,
      writerExitSignal: writerExit.signal, firstRestartExitSignal: restartedExit.signal,
      inclusionExitSignal: inclusionExit.signal, finalizationExitSignal: finalizationExit.signal,
      recoveryStopSignal: recoveryExit.signal, checkpointRetained: true, deploymentContextRetained: true,
      ownershipVerified: true, ownershipReleasedAfterClose: true, chainId: CHAIN_ID, confirmations: 2,
      autonomousRecovery: true, originalReservation: true, transactionHash: pendingHash, nativeNonceBefore: relayerNonceBeforeCrash,
      nativeNonceAfter: relayerNonceAfterCrash, journalEntries: 2, settledAudits: 1,
      reconciliationChecked: recoveredReconciliation.checked, reconciliationExceptions: recoveredReconciliation.exceptions.length }));
    console.log(JSON.stringify({ check: 'post-quorum-settlement', settledBaseUnits: laterAmount.toString(),
      transactionHash: laterSettled.tx_hash, block: laterSettled.block_number, journalEntries: 2 }));

    phase = 'all-validator restart and catch-up';
    await bounded(phase, () => compose('start', 'validator4'), 30000);
    possiblyStopped.delete('validator4');
    const recovered = await poll(phase, () => agreement(providers, generated.validators));
    assert.ok(recovered.height >= laterSettled.block_number!, 'Restarted validator did not catch up');
    console.log(JSON.stringify({ check: 'validator-recovery', ...recovered }));

    const observationContext: ObservationContext = { chainId: CHAIN_ID, genesisHash: genesis.hash.toLowerCase(),
      router: routerAddress.toLowerCase(), startBlock: 0, confirmations: 2 };
    async function verifyObservedSettlements(snapshot: ObservationSnapshot,
      expected: { payment: ObservedPayment; row: RecordRow }[]) {
      assert.equal(snapshot.events.length, expected.length, 'Observer must persist exactly the known settlements globally');
      assert.equal(new Set(snapshot.events.map(event => event.paymentId)).size, expected.length,
        'Every observed payment must be distinct');
      for (const { payment: expectedPayment, row } of expected) {
        const journal = store.journal(row.id);
        assert.ok(journal && row.status === 'settled' && row.tx_hash && row.block_hash && row.block_number !== null,
          'Expected financial journal must have complete settlement provenance');
        const event = snapshot.events.find(item => item.paymentId === expectedPayment.paymentId.toLowerCase());
        assert.ok(event, 'Known settlement must be present in the observation store');
        sameEvidence({ paymentId: event.paymentId, payer: event.payer, payee: event.payee, token: event.token,
          amount: event.amount, nonce: event.nonce, transactionHash: event.transactionHash,
          blockNumber: event.blockNumber, blockHash: event.blockHash },
        { paymentId: expectedPayment.paymentId.toLowerCase(), payer: expectedPayment.payer.toLowerCase(),
          payee: expectedPayment.payee.toLowerCase(), token: expectedPayment.token.toLowerCase(),
          amount: expectedPayment.amount, nonce: expectedPayment.nonce, transactionHash: row.tx_hash.toLowerCase(),
          blockNumber: row.block_number, blockHash: row.block_hash.toLowerCase() },
        'Observed settlement fields must match the accepted payment and settled financial row');
        sameEvidence({ token: event.token, payer: event.payer, payee: event.payee, amount: event.amount,
          transactionHash: event.transactionHash, blockNumber: event.blockNumber, blockHash: event.blockHash },
        { token: journal.token.toLowerCase(), payer: journal.debit_account.toLowerCase(),
          payee: journal.credit_account.toLowerCase(), amount: journal.amount,
          transactionHash: journal.tx_hash.toLowerCase(), blockNumber: journal.block_number,
          blockHash: journal.block_hash.toLowerCase() }, 'Observed settlement must match its financial journal');
        const receipt = await bounded('observer receipt provenance', () => provider.getTransactionReceipt(row.tx_hash!), 10000);
        assert.ok(receipt?.status === 1 && receipt.hash.toLowerCase() === event.transactionHash &&
          receipt.blockNumber === event.blockNumber && receipt.blockHash.toLowerCase() === event.blockHash,
        'Observed transaction must have its original successful receipt');
        const logs = receipt.logs.filter(log => log.address.toLowerCase() === observationContext.router &&
          log.topics[0]?.toLowerCase() === SETTLEMENT_TOPIC.toLowerCase());
        assert.equal(logs.length, 1, 'Known receipt must contain exactly one router settlement event');
        const encoded = settlementInterface.encodeEventLog(settlementInterface.getEvent('PaymentSettled')!,
          [expectedPayment.paymentId, expectedPayment.payer, expectedPayment.payee, expectedPayment.token,
            expectedPayment.amount, expectedPayment.nonce]);
        sameEvidence({ transactionIndex: event.transactionIndex, logIndex: event.logIndex,
          topics: event.topics, data: event.data },
        { transactionIndex: receipt.index, logIndex: logs[0].index,
          topics: encoded.topics.map(topic => topic.toLowerCase()), data: encoded.data.toLowerCase() },
        'Observed log position and canonical bytes must match the accepted payment receipt');
        sameEvidence({ topics: event.topics, data: event.data },
          { topics: logs[0].topics.map(topic => topic.toLowerCase()), data: logs[0].data.toLowerCase() },
          'Observed canonical bytes must match the original router log');
      }
    }
    async function runObserver(label: string, expectedNewEvents: number, expectedFrom: number,
      expected: { payment: ObservedPayment; row: RecordRow }[], retained?: ObservationSnapshot) {
      phase = label;
      const financialBefore = ledgerSnapshot(store.db, laterAccepted.row.id);
      const changesBefore = store.db.prepare('SELECT total_changes() AS count').get()!.count;
      const minedNonceBefore = await bounded(label, () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
      let handle!: IndexerCliHandle;
      const exit = await bounded(label, () => {
        handle = startEventIndexer({ RPC_URL: 'http://127.0.0.1:' + PORTS[0], CHAIN_ID: String(CHAIN_ID),
          ROUTER_ADDRESS: routerAddress, INDEXER_DB_PATH: observationPath,
          INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64', RPC_TIMEOUT_MS: '3000',
          // This sentinel is the actual financial path; the observer must ignore DB_PATH.
          DB_PATH: ledgerPath, TEMP: ledgerDirectory, TMP: ledgerDirectory, TMPDIR: ledgerDirectory
        }, child => { indexerHandles.push(child); });
        return handle.exit;
      }, 30000);
      assert.ok(handle.closed && exit.code === 0 && exit.signal === null,
        'Observer must complete naturally with exit zero, before cleanup');
      const pid = handle.child.pid;
      assert.ok(pid && pid !== process.pid && indexerHandles.every(other => other === handle || other.child.pid !== pid),
        'Each observer invocation must have a distinct child process');
      assert.ok(!handle.output.stdout.includes('unused-indexer-signer-sentinel') &&
        !handle.output.stderr.includes('unused-indexer-signer-sentinel') &&
        !handle.output.stdout.includes('unused-indexer-api-sentinel') &&
        !handle.output.stderr.includes('unused-indexer-api-sentinel'), 'Observer must not disclose environment sentinels');
      const report = eventIndexReport(handle);
      sameEvidence(ledgerSnapshot(store.db, laterAccepted.row.id), financialBefore,
        'Observer CLI must not change financial payments, journals, audit, context, sequence or schema');
      assert.ok(store.db.prepare('SELECT total_changes() AS count').get()!.count === changesBefore,
        'Observer CLI must not change the parent financial connection total_changes counter');
      const minedNonceAfter = await bounded(label, () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
      assert.equal(minedNonceAfter, minedNonceBefore, 'Observer CLI must not consume a mined relayer nonce');
      const snapshot = observationSnapshot(observationPath, observationContext);
      assert.equal(report.fromBlock, expectedFrom, 'Observer must resume from the retained checkpoint');
      assert.equal(report.indexedEvents, expectedNewEvents, 'Observer must report only newly indexed settlement events');
      assert.ok(report.indexedBlocks >= 0 && report.indexedBlocks <= 64 &&
        report.nextBlock === report.fromBlock + report.indexedBlocks, 'Observer must respect the bounded block range');
      assert.ok(report.checkpoint && report.confirmedHead !== null &&
        report.checkpoint.number <= report.confirmedHead && report.nextBlock === report.checkpoint.number + 1,
      'Observer checkpoint must remain within its captured confirmed head');
      assert.ok(report.checkpoint.number >= Math.max(...expected.map(item => item.row.block_number!)),
        'Observer checkpoint must cover every known settled receipt');
      sameEvidence(snapshot.checkpoint, report.checkpoint, 'Observer checkpoint must survive process exit and store reopen');
      assert.equal(snapshot.blocks.length, report.nextBlock, 'Observation store must retain every block from genesis');
      if (retained) {
        sameEvidence(snapshot.blocks.slice(0, retained.blocks.length), retained.blocks,
          'Restart must retain all previously observed blocks');
        sameEvidence(snapshot.events.slice(0, retained.events.length), retained.events,
          'Restart must retain every original observed event and provenance field');
        assert.ok(snapshot.checkpoint!.number >= retained.checkpoint!.number,
          'Restarted observer checkpoint must not regress');
      }
      await verifyObservedSettlements(snapshot, expected);
      return { pid, report, snapshot, minedNonceBefore, minedNonceAfter };
    }
    const eoaObservations = [{ payment, row: settled }, { payment: laterPayment, row: laterSettled }];
    const initialObservation = await runObserver('initial settlement event observation', 2, 0, eoaObservations);

    phase = 'contract-wallet fixture deployment and approval';
    const fixture = compileTestWallet(); // Acceptance-only, never a production artifact.
    const walletFunding = parseUnits('100', 6), walletAmount = parseUnits('12.5', 6);
    const contractWallet: any = await bounded(phase, async () => {
      const wallet: any = await new ContractFactory(fixture.abi, fixture.bytecode, payer).deploy(payer.address);
      await wallet.waitForDeployment();
      const address = await wallet.getAddress();
      await (await token.setAllowed(address, true)).wait();
      await (await token.mint(address, walletFunding)).wait();
      await (await wallet.execute(await token.getAddress(), token.interface.encodeFunctionData('approve',
        [await router.getAddress(), walletFunding]))).wait();
      await (await wallet.setRequiredCaller(await router.getAddress())).wait();
      return wallet;
    }, 90000);
    const walletAddress = await contractWallet.getAddress();
    phase = 'contract-wallet two-validator stop and block drain';
    possiblyStopped.add('validator4');
    await bounded(phase, () => compose('stop', 'validator4'), 30000);
    possiblyStopped.add('validator3');
    await bounded(phase, () => compose('stop', 'validator3'), 30000);
    const walletBaseline = await quietPair(phase, generated.validators);

    phase = 'pending ERC-1271 wallet settlement without quorum';
    const walletBlock = await bounded(phase, () => provider.getBlock('latest'), 10000);
    assert.ok(walletBlock, 'Wallet payment block is unavailable');
    const walletPayment = { ...payment, paymentId: id(randomBytes(24).toString('hex')),
      payer: walletAddress, amount: walletAmount.toString(), nonce: '0', deadline: String(walletBlock.timestamp + 3600) };
    const walletSignature = await payer.signTypedData(service.signingDomain, paymentTypes, walletPayment);
    const walletDigest = await bounded(phase, () => router.hashPayment(walletPayment), 10000);
    assert.equal(await bounded(phase, () => contractWallet.isValidSignature.staticCall(walletDigest, walletSignature), 10000),
      '0xffffffff', 'Direct owner call must fail the router-caller requirement');
    const walletAccepted = await bounded(phase,
      () => service.accept({ payment: walletPayment, signature: walletSignature }), 10000);
    const walletRelayerNonce = await bounded(phase, () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
    await bounded(phase, () => service.tick(), 20000);
    const walletPending = store.get(walletAccepted.row.id)!;
    assert.equal(walletPending.status, 'broadcast', 'No-quorum wallet payment must retain its reservation');
    assert.ok(walletPending.raw_tx && walletPending.tx_hash, 'Wallet transaction provenance is required');
    const walletPendingRaw = walletPending.raw_tx, walletPendingHash = walletPending.tx_hash;
    await poll('both live nodes accepted the wallet transaction', async () => {
      const transactions = await Promise.all(pair.map(node => node.getTransaction(walletPendingHash)));
      if (transactions.some(transaction => !transaction)) return;
      assert.ok(transactions.every(transaction => transaction!.hash === walletPendingHash && transaction!.blockNumber === null),
        'Wallet transaction must be pending on both live nodes');
      return true;
    }, 20000);
    const walletProjection = () => JSON.stringify({ payments: store.list(), journals: store.journals(), audit: store.events(),
      changes: store.db.prepare('SELECT total_changes() AS count').get()!.count });
    const heldWalletProjection = walletProjection();
    phase = 'contract-wallet quorum observation';
    const walletHalted = await bounded(phase, () => observeHalted(async () => {
      await service.tick();
      const sample = await agreement(pair, generated.validators);
      if (!sample) throw new AcceptanceFailure('Surviving RPC nodes do not agree during wallet quorum loss');
      const [receipts, transactions, payeeBalance, walletBalance, walletNonce, payerNonce, processed, relayerNonce] = await Promise.all([
        Promise.all(pair.map(node => node.getTransactionReceipt(walletPendingHash))),
        Promise.all(pair.map(node => node.getTransaction(walletPendingHash))),
        token.balanceOf(payee.address), token.balanceOf(walletAddress), router.nonces(walletAddress),
        router.nonces(payer.address), router.processed(walletAddress, walletPayment.paymentId),
        provider.getTransactionCount(relayer.address, 'latest')
      ]);
      assert.ok(receipts.every(receipt => receipt === null), 'Wallet transaction gained a receipt without quorum');
      assert.ok(transactions.every(transaction => transaction?.hash === walletPendingHash && transaction.blockNumber === null),
        'Wallet transaction must remain pending on both live nodes');
      assert.ok(walletProjection() === heldWalletProjection, 'Wallet quorum loss changed the reservation, journals or audit');
      assert.equal(store.journals().length, 2);
      assert.equal(payeeBalance, amount + laterAmount);
      assert.equal(walletBalance, walletFunding);
      assert.equal(walletNonce, 0n);
      assert.equal(payerNonce, 2n);
      assert.equal(processed, false);
      assert.equal(relayerNonce, walletRelayerNonce);
      return sample;
    }, walletBaseline), 45000);
    console.log(JSON.stringify({ check: 'erc1271-quorum-loss', stoppedServices: ['validator3', 'validator4'],
      height: walletHalted.height, hash: walletHalted.hash, observedMs: walletHalted.elapsedMs,
      observations: walletHalted.observations, pendingTransactionHash: walletPendingHash, journalEntries: 2,
      walletBaseUnits: walletFunding.toString(), payeeBaseUnits: (amount + laterAmount).toString(), payerNonce: 0 }));

    phase = 'restore three-validator quorum for contract wallet';
    await bounded(phase, () => compose('start', 'validator3'), 30000);
    possiblyStopped.delete('validator3');
    const walletRestored = await poll(phase, async () => {
      const sample = await agreement(providers.slice(0, 3), generated.validators);
      return sample && sample.height >= walletBaseline.height + 2 ? sample : undefined;
    }, 300000);
    phase = 'settle original contract-wallet reservation after quorum restoration';
    const walletSettled = await poll(phase, async () => {
      await service.tick();
      const row = store.get(walletAccepted.row.id)!;
      if (row.status === 'failed' || row.status === 'review')
        throw new AcceptanceFailure('Contract-wallet payment entered ' + row.status + ' state');
      return row.status === 'settled' ? row : undefined;
    }, 60000);
    assert.equal((await bounded(phase,
      () => service.accept({ payment: walletPayment, signature: walletSignature }), 10000)).replay, true);
    await bounded(phase, () => service.tick(), 10000);
    assert.equal(walletSettled.tx_hash, walletPendingHash, 'Wallet recovery must settle the original hash');
    assert.equal(walletSettled.raw_tx, walletPendingRaw, 'Wallet recovery must retain the original signed bytes');
    assert.equal(await provider.getTransactionCount(relayer.address, 'latest'), walletRelayerNonce + 1,
      'Wallet recovery must consume one native nonce');
    const walletJournal = store.journal(walletAccepted.row.id)!;
    assert.equal(walletJournal.debit_account, walletAddress, 'Journal must debit the contract wallet');
    assert.equal(walletJournal.credit_account, payee.address);
    assert.equal(walletJournal.amount, walletAmount.toString());
    assert.equal(walletJournal.tx_hash, walletSettled.tx_hash);
    assert.equal(store.journals().length, 3, 'Wallet replay must not create another journal');
    assert.equal(store.events().filter(event => event.payment_id === walletAccepted.row.id && event.action === 'settled').length, 1);
    const expectedPayee = amount + laterAmount + walletAmount, expectedWallet = walletFunding - walletAmount;
    assert.equal(await token.balanceOf(payee.address), expectedPayee);
    assert.equal(await token.balanceOf(walletAddress), expectedWallet);
    assert.equal(await router.nonces(walletAddress), 1n);
    console.log(JSON.stringify({ check: 'erc1271-settlement', wallet: walletAddress, settledBaseUnits: walletAmount.toString(),
      transactionHash: walletSettled.tx_hash, block: walletSettled.block_number, journalEntries: 3,
      payeeBaseUnits: expectedPayee.toString(), walletBaseUnits: expectedWallet.toString(), payerNonce: 1 }));

    phase = 'all-validator contract-wallet catch-up';
    await bounded(phase, () => compose('start', 'validator4'), 30000);
    possiblyStopped.delete('validator4');
    const walletRecovered = await poll(phase, async () => {
      const sample = await agreement(providers, generated.validators);
      return sample && sample.height >= walletSettled.block_number! ? sample : undefined;
    });
    console.log(JSON.stringify({ check: 'erc1271-quorum-recovery', transactionHash: walletPendingHash,
      originalReservation: true, block: walletSettled.block_number, threeNodeRecoveryHeight: walletRestored.height,
      journalEntries: 3, ...walletRecovered }));

    phase = 'queued contract-wallet authorization revocation';
    const revokedPayment = { ...walletPayment, paymentId: id(randomBytes(24).toString('hex')),
      amount: parseUnits('1.25', 6).toString(), nonce: '1' };
    const revokedSignature = await payer.signTypedData(service.signingDomain, paymentTypes, revokedPayment);
    const nonceBeforeRevocation = await bounded(phase, () => relayer.getNonce('pending'), 10000);
    const revokedAccepted = await bounded(phase,
      () => service.accept({ payment: revokedPayment, signature: revokedSignature }), 10000);
    assert.equal(revokedAccepted.row.status, 'queued');
    assert.equal(revokedAccepted.row.raw_tx, null);
    const revocationReceipt = await bounded(phase, async () => (await contractWallet.setRevoked(true)).wait(), 30000);
    assert.ok(revocationReceipt, 'Wallet revocation must be mined before worker preparation');
    assert.equal(await bounded(phase,
      () => router.isValidPaymentSignature(revokedPayment, revokedSignature), 10000), false);
    await bounded(phase, () => service.tick(), 20000);
    await bounded(phase, () => service.tick(), 10000);
    const revokedRow = store.get(revokedAccepted.row.id)!;
    assert.equal(revokedRow.status, 'failed', 'Revoked queued authorization must fail preflight');
    assert.equal(revokedRow.raw_tx, null, 'Revoked authorization must not sign a native transaction');
    assert.equal(revokedRow.tx_hash, null);
    assert.equal(store.journal(revokedRow.id), undefined);
    assert.equal(store.journals().length, 3);
    assert.equal(store.events().filter(event => event.payment_id === revokedRow.id && event.action === 'failed').length, 1);
    assert.equal(await bounded(phase, () => relayer.getNonce('pending'), 10000), nonceBeforeRevocation);
    const reconciliation = await bounded(phase, () => service.reconcile(), 15000);
    assert.equal(reconciliation.checked, 3);
    assert.deepEqual(reconciliation.exceptions, []);

    phase = 'all-validator contract-wallet state agreement';
    const walletAgreement = await poll(phase, async () => {
      const sample = await agreement(providers, generated.validators);
      return sample && sample.height >= revocationReceipt.blockNumber ? sample : undefined;
    });
    await bounded(phase, () => Promise.all(providers.map(async node => {
      const nodeToken: any = token.connect(node), nodeRouter: any = router.connect(node);
      const tag = { blockTag: walletAgreement.height };
      assert.equal(await nodeToken.balanceOf(payee.address, tag), expectedPayee);
      assert.equal(await nodeToken.balanceOf(walletAddress, tag), expectedWallet);
      assert.equal(await nodeRouter.nonces(walletAddress, tag), 1n);
      assert.equal(await nodeRouter.nonces(payer.address, tag), 2n);
      assert.equal(await nodeRouter.processed(walletAddress, walletPayment.paymentId, tag), true);
      assert.equal(await nodeRouter.processed(walletAddress, revokedPayment.paymentId, tag), false);
      assert.equal(await nodeRouter.isValidPaymentSignature(revokedPayment, revokedSignature, tag), false);
    })), 20000);
    console.log(JSON.stringify({ check: 'erc1271-revocation', failedBeforeBroadcast: true, journalEntries: 3,
      payerNonce: 1, relayerNonceUnchanged: true, reconciliationChecked: reconciliation.checked,
      reconciliationExceptions: reconciliation.exceptions.length, ...walletAgreement }));
    const allObservations = [...eoaObservations, { payment: walletPayment, row: walletSettled }];
    const resumedObservation = await runObserver('resumed settlement event observation', 1,
      initialObservation.report.nextBlock, allObservations, initialObservation.snapshot);
    const repeatedObservation = await runObserver('repeated settlement event observation', 0,
      resumedObservation.report.nextBlock, allObservations, resumedObservation.snapshot);
    sameEvidence(repeatedObservation.snapshot.events, resumedObservation.snapshot.events,
      'Repeated observer must retain exactly the three existing settlement events');
    console.log(JSON.stringify({ check: 'settlement-event-observer', chainId: CHAIN_ID, confirmations: 2,
      startBlock: 0, maxBlocksPerPass: 64, fileBacked: true, financialDatabaseSeparate: true,
      naturalExitCodes: [0, 0, 0], observerPids: [initialObservation.pid, resumedObservation.pid, repeatedObservation.pid],
      passes: [initialObservation, resumedObservation, repeatedObservation].map(pass => ({
        ...pass.report, persistedEvents: pass.snapshot.events.length,
        minedRelayerNonceBefore: pass.minedNonceBefore, minedRelayerNonceAfter: pass.minedNonceAfter })),
      settlements: repeatedObservation.snapshot.events.map(event => ({ paymentId: event.paymentId,
        payer: event.payer, payee: event.payee, token: event.token, amount: event.amount, nonce: event.nonce,
        transactionHash: event.transactionHash, transactionIndex: event.transactionIndex, logIndex: event.logIndex,
        blockNumber: event.blockNumber, blockHash: event.blockHash })),
      originalEoaEventsRetained: true, contractWalletEventObserved: true, repeatedEventsRetained: true,
      receiptAndJournalProvenanceVerified: true, checkpointRetainedAfterClose: true,
      financialProjectionUnchanged: true, parentTotalChangesUnchanged: true, minedRelayerNonceUnchanged: true }));
    phase = 'stored journal and observation comparison';
    const comparisonFinancialReader = new DatabaseSync(ledgerPath, { readOnly: true });
    comparisonReaders.push(comparisonFinancialReader);
    const comparisonObservationReader = new DatabaseSync(observationPath, { readOnly: true });
    comparisonReaders.push(comparisonObservationReader);
    const comparisonVersions = () => comparisonReaders.map(db => {
      const query = db.prepare('PRAGMA data_version'); query.setReadBigInts(true);
      return query.get()!.data_version;
    });
    const comparisonSnapshots = () => [readOnlyDatabaseSnapshot(ledgerPath), readOnlyDatabaseSnapshot(observationPath)];
    const comparisonBefore = comparisonSnapshots(), versionsBefore = comparisonVersions();
    const comparisonChanges = store.db.prepare('SELECT total_changes() AS count').get()!.count;
    const comparisonNonce = await bounded(phase, () => provider.getTransactionCount(relayer.address, 'latest'), 10000);
    const comparisonReports: ObservationComparisonReport[] = [];
    const expectedComparisonReports: ObservationComparisonReport[] = [];
    for (const { payment: acceptedPayment, row } of allObservations) {
      assert.equal(row.status, 'settled', 'Only the three journaled settlements are comparison candidates');
      const event = repeatedObservation.snapshot.events.find(item =>
        item.payer === acceptedPayment.payer.toLowerCase() && item.paymentId === acceptedPayment.paymentId.toLowerCase());
      const recordedBlock = repeatedObservation.snapshot.blocks.find(block => block.number === row.block_number);
      assert.ok(event && recordedBlock && row.tx_hash && row.block_hash && row.block_number !== null,
        'Each comparison needs independently receipt-validated observation and journal provenance');
      const expectedSettlement = {
        paymentId: acceptedPayment.paymentId.toLowerCase(), payer: acceptedPayment.payer.toLowerCase(),
        payee: acceptedPayment.payee.toLowerCase(), token: acceptedPayment.token.toLowerCase(),
        amount: acceptedPayment.amount, nonce: acceptedPayment.nonce,
        transactionHash: row.tx_hash.toLowerCase(), blockNumber: row.block_number, blockHash: row.block_hash.toLowerCase()
      };
      const expectedReport: ObservationComparisonReport = {
        version: 1, scope: 'stored-public-evidence', outcome: 'match', recordId: row.id, paymentStatus: 'settled',
        context: { chainId: CHAIN_ID, genesisHash: observationContext.genesisHash, router: observationContext.router },
        boundary: { startBlock: 0, confirmations: 2, checkpoint: repeatedObservation.snapshot.checkpoint, position: 'within-boundary' },
        recordedBlock: { ...recordedBlock }, journal: expectedSettlement,
        observation: { ...expectedSettlement, transactionIndex: event.transactionIndex, logIndex: event.logIndex }, differences: []
      };
      let handle!: ComparisonCliHandle;
      const exit = await bounded(phase, () => {
        // No actual RPC URL, signer or API credential is supplied to this offline command.
        handle = startObservationComparison([ledgerPath, observationPath, row.id], ledgerDirectory,
          child => { comparisonHandles.push(child); });
        return handle.exit;
      }, 25000);
      assert.ok(handle.closed && exit.code === 0 && exit.signal === null &&
        !handle.output.spawnFailed && !handle.output.overflow, 'Comparison must complete naturally before cleanup');
      assert.ok(handle.process.pid && handle.process.pid !== process.pid &&
        comparisonHandles.every(other => other === handle || other.process.pid !== handle.process.pid),
      'Each comparison must use a distinct registered child');
      assert.equal(handle.output.stdout.trim().split(/\r?\n/).length, 1, 'Comparison must emit one public report');
      for (const marker of ['unused-comparison-signer-canary', 'unused-comparison-api-canary', ledgerDirectory])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker), 'Comparison diagnostics must omit private configuration');
      const report = JSON.parse(handle.output.stdout) as ObservationComparisonReport;
      assert.ok(isDeepStrictEqual(report, expectedReport), 'Comparison report must equal the independently verified public evidence');
      sameEvidence(comparisonSnapshots(), comparisonBefore, 'Comparison must preserve both full logical database projections');
      assert.ok(isDeepStrictEqual(comparisonVersions(), versionsBefore),
        'Comparison must not commit through another database connection');
      assert.equal(store.db.prepare('SELECT total_changes() AS count').get()!.count, comparisonChanges,
        'Comparison must preserve the parent financial write count');
      assert.equal(await bounded(phase, () => provider.getTransactionCount(relayer.address, 'latest'), 10000), comparisonNonce,
        'Comparison must preserve the mined relayer nonce');
      comparisonReports.push(report); expectedComparisonReports.push(expectedReport);
    }
    const expectedBatch: ObservationComparisonBatchReport = {
      version: 1, scope: 'stored-public-evidence', mode: 'batch', recordCount: expectedComparisonReports.length,
      outcomeCounts: { match: expectedComparisonReports.length, contradiction: 0,
        'not-observed-in-recorded-block': 0, 'outside-boundary': 0, 'no-recorded-block': 0 },
      records: expectedComparisonReports
    };
    let batchHandle!: ComparisonCliHandle;
    const batchExit = await bounded(phase, () => {
      batchHandle = startObservationComparison(['--batch', ledgerPath, observationPath,
        ...expectedComparisonReports.map(report => report.recordId)], ledgerDirectory,
      child => { comparisonHandles.push(child); });
      return batchHandle.exit;
    }, 25000);
    assert.ok(batchHandle.closed && batchExit.code === 0 && batchExit.signal === null &&
      !batchHandle.output.spawnFailed && !batchHandle.output.overflow, 'Batch comparison must complete naturally before cleanup');
    assert.ok(batchHandle.process.pid && batchHandle.process.pid !== process.pid &&
      comparisonHandles.every(other => other === batchHandle || other.process.pid !== batchHandle.process.pid),
    'Batch comparison must use its own registered child');
    assert.equal(batchHandle.output.stdout.trim().split(/\r?\n/).length, 1, 'Batch comparison must emit one public report');
    const batchOutputBytes = Buffer.byteLength(batchHandle.output.stdout, 'utf8');
    assert.ok(batchOutputBytes <= 24576, 'Batch comparison must respect its complete serialized output budget');
    for (const marker of ['unused-comparison-signer-canary', 'unused-comparison-api-canary', ledgerDirectory])
      assert.ok(!(batchHandle.output.stdout + batchHandle.output.stderr).includes(marker),
        'Batch comparison diagnostics must omit private configuration');
    const batchReport = JSON.parse(batchHandle.output.stdout) as ObservationComparisonBatchReport;
    assert.ok(isDeepStrictEqual(batchReport, expectedBatch), 'Batch report must equal every independently verified public record and count');
    sameEvidence(comparisonSnapshots(), comparisonBefore, 'Batch comparison must preserve both full logical database projections');
    assert.ok(isDeepStrictEqual(comparisonVersions(), versionsBefore),
      'Batch comparison must not commit through another database connection');
    assert.equal(store.db.prepare('SELECT total_changes() AS count').get()!.count, comparisonChanges,
      'Batch comparison must preserve the parent financial write count');
    assert.equal(await bounded(phase, () => provider.getTransactionCount(relayer.address, 'latest'), 10000), comparisonNonce,
      'Batch comparison must preserve the mined relayer nonce');
    console.log(JSON.stringify({ check: 'stored-journal-observation-comparison',
      actualCliLifetimes: comparisonHandles.length, naturalExitCodes: comparisonHandles.map(() => 0),
      singleCliLifetimes: comparisonReports.length, batchCliLifetimes: 1, batchRecordCount: batchReport.recordCount,
      batchOutcomeCounts: batchReport.outcomeCounts, batchRecordIds: batchReport.records.map(report => report.recordId),
      batchOutputBytes,
      comparisonPids: comparisonHandles.map(handle => handle.process.pid), outcomes: comparisonReports.map(report => report.outcome),
      financialStatuses: comparisonReports.map(report => report.paymentStatus),
      comparedRecords: comparisonReports.map(report => ({ recordId: report.recordId, scope: report.scope,
        amount: report.journal.amount, transactionHash: report.journal.transactionHash,
        blockNumber: report.journal.blockNumber, transactionIndex: report.observation!.transactionIndex,
        logIndex: report.observation!.logIndex })),
      eoaRecords: 2, contractWalletRecords: 1, walletPolicyRevokedBeforeComparison: true,
      recordedCheckpoint: repeatedObservation.snapshot.checkpoint, financialProjectionUnchanged: true,
      observationProjectionUnchanged: true, databaseDataVersionsUnchanged: true, parentTotalChangesUnchanged: true,
      minedRelayerNonceUnchanged: true, actualRpcOrSignerCredentialsProvided: false }));
    console.log(JSON.stringify({ result: 'passed', elapsedMs: Date.now() - started,
      checks: ['four-validator-agreement', 'signed-settlement', 'one-validator-failure',
        'two-validator-quorum-loss', 'rpc-cli-repeated-crash', 'quorum-restoration', 'rpc-cli-inclusion-crash',
        'rpc-cli-finalization-crash', 'rpc-cli-crash-recovery',
        'post-quorum-settlement', 'validator-recovery',
        'erc1271-quorum-loss', 'erc1271-settlement', 'erc1271-quorum-recovery', 'erc1271-revocation',
        'settlement-event-observer', 'stored-journal-observation-comparison'] }));
  } catch (error) {
    // Avoid dumping transaction arguments, generated keys, or wallet objects into CI logs.
    const reason = error instanceof AcceptanceFailure || error instanceof QuorumObservationError ? ' (' + error.message + ')' : '';
    throw new Error('Besu acceptance failed during ' + phase + reason + '; inspect the validator logs');
  } finally {
    for (const handle of comparisonHandles) {
      try { await stopObservationComparison(handle); }
      catch {
        console.error('Cleanup could not confirm comparison process termination; databases retained');
        process.exitCode = 1;
        handle.process.unref(); handle.process.stdout?.destroy(); handle.process.stderr?.destroy();
      }
    }
    let comparisonReadersClosed = true;
    for (const db of comparisonReaders) {
      try { db.close(); }
      catch {
        comparisonReadersClosed = false; process.exitCode = 1;
        console.error('Cleanup could not close comparison read observers; databases retained');
      }
    }
    for (const handle of indexerHandles) {
      try { await stopEventIndexer(handle); }
      catch {
        console.error('Cleanup could not confirm event observer termination; observation and financial databases retained');
        process.exitCode = 1;
        handle.child.unref(); handle.child.stdout?.destroy(); handle.child.stderr?.destroy();
      }
    }
    for (const handle of cliHandles) {
      try { await handle.kill(); }
      catch {
        console.error('Cleanup could not confirm RPC CLI termination; ledger retained');
        process.exitCode = 1;
        // Only these registered task children and their pipes may be detached.
        handle.child.unref(); handle.child.stdout?.destroy(); handle.child.stderr?.destroy();
      }
    }
    let receiptProxyClosed = true;
    if (receiptProxy) {
      try { await receiptProxy.close(); }
      catch {
        receiptProxyClosed = false;
        console.error('Cleanup could not confirm receipt gate proxy closure; ledger retained');
        process.exitCode = 1;
      }
    }
    try { closeObserver(); }
    catch { console.error('Cleanup could not close the read-only ledger observer; ledger retained'); process.exitCode = 1; }
    if (comparisonHandles.some(handle => !handle.closed) || !comparisonReadersClosed ||
      indexerHandles.some(handle => !handle.closed) ||
      cliHandles.some(handle => !closedCliHandles.has(handle)) || !receiptProxyClosed) {
      // An unconfirmed autonomous writer must not regain quorum against the retained ledger.
      console.error('Cleanup skipped validator restoration because child or receipt proxy closure is unconfirmed; databases retained');
      process.exitCode = 1;
    } else {
      for (const validator of possiblyStopped) {
        try { await compose('start', validator); }
        catch { console.error('Cleanup could not restart clearledger-dev ' + validator); process.exitCode = 1; }
      }
    }
    for (const provider of providers) provider.destroy();
    try { closeStore(); }
    catch { console.error('Cleanup could not close the acceptance ledger; ledger retained'); process.exitCode = 1; }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verifyNetwork().catch(error => { console.error(error.message); process.exitCode = 1; });
}
