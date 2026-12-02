import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Interface, type JsonRpcProvider } from 'ethers';
import { makeServer } from '../src/http.ts';
import { digest, domain, type Payment } from '../src/payment.ts';
import { PaymentService } from '../src/service.ts';
import { Store } from '../src/store.ts';
import { requestReconciliation, RECONCILIATION_TIMEOUT_MESSAGE } from '../web/reconciliation.ts';
import { fixtureRelayer, settleAbi, signedSettlement, withFixtureLogsBloom } from './fixtures/signed-settlement.ts';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('the default reconciliation response deadline bounds an uncancellable transport and ignores its late result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parent = new AbortController(), late = deferred<{ checked: number }>();
  let signal: AbortSignal | undefined, calls = 0, settled = false;
  const pending = requestReconciliation(async child => {
    calls++; signal = child; return late.promise;
  }, parent.signal);
  const rejected = assert.rejects(pending, { message: RECONCILIATION_TIMEOUT_MESSAGE });
  void pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    t.mock.timers.tick(59_999); await Promise.resolve();
    assert.equal(settled, false); assert.equal(signal?.aborted, false);
    t.mock.timers.tick(1); await rejected;
    assert.equal(signal?.aborted, true); assert.equal(parent.signal.aborted, false);
    late.resolve({ checked: 1 }); await late.promise; await Promise.resolve();
    assert.equal(calls, 1, 'A deadline must not automatically submit another reconciliation');
  } finally { late.resolve({ checked: 1 }); }
});

test('a late reconciliation transport rejection is consumed after the client deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred<never>();
  const pending = requestReconciliation(() => late.promise, new AbortController().signal, 10);
  const rejected = assert.rejects(pending, { message: RECONCILIATION_TIMEOUT_MESSAGE });
  t.mock.timers.tick(10); await rejected;
  late.reject(new Error('Late transport failure'));
  // Do not attach a test-owned rejection handler: node:test must observe any
  // unhandled late failure if the response race stopped consuming it.
  await new Promise<void>(done => setImmediate(done));
});

test('parent cancellation ends reconciliation waits and a completed response detaches cancellation and its timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parent = new AbortController(), late = deferred<number>();
  const reason = new Error('Connection replaced');
  let cancelledSignal: AbortSignal | undefined;
  const pending = requestReconciliation(async signal => { cancelledSignal = signal; return late.promise; }, parent.signal, 20);
  const rejected = assert.rejects(pending, error => error === reason);
  try {
    parent.abort(reason); await rejected;
    assert.equal(cancelledSignal?.reason, reason);
  } finally { late.resolve(1); }
  const completedParent = new AbortController();
  let completedSignal: AbortSignal | undefined;
  const result = await requestReconciliation(async signal => { completedSignal = signal; return { checked: 1 }; },
    completedParent.signal, 20);
  assert.deepEqual(result, { checked: 1 });
  completedParent.abort(); t.mock.timers.tick(20);
  assert.equal(completedSignal?.aborted, false, 'Completed work must not retain a timer or parent abort listener');
});

test('invalid reconciliation response budgets and already cancelled parents never enter the transport', async () => {
  let calls = 0;
  const send = async () => { calls++; return 1; };
  for (const timeout of [0, -1, 0.5, NaN, Infinity, 2147483648, Number.MAX_SAFE_INTEGER])
    await assert.rejects(requestReconciliation(send, new AbortController().signal, timeout), RangeError);
  const parent = new AbortController(), reason = new Error('Already cancelled');
  parent.abort(reason);
  await assert.rejects(requestReconciliation(send, parent.signal), error => error === reason);
  assert.equal(calls, 0);
});

async function within<T>(pending: Promise<T>, timeoutMs = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Reconciliation client fixture exceeded its bound')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

// Native authenticated HTTP and actual file-backed SQLite/PaymentService. Chain
// replies are synthetic; this is not EVM, autonomous CLI or browser execution.
test('a timed-out reconciliation client leaves its server scan draining until a late review commits durably', {
  timeout: 15000
}, async t => {
  const workRoot = resolve(fileURLToPath(new URL('../', import.meta.url)), '../../work');
  const prefix = 'reconciliation-client-deadline-';
  mkdirSync(workRoot, { recursive: true });
  const directory = mkdtempSync(join(workRoot, prefix)), db = join(directory, 'journal.sqlite');
  const releaseReceipt = deferred<void>(), receiptEntered = deferred<void>();
  let store: Store | undefined, server: ReturnType<typeof makeServer> | undefined;
  let storeClosed = false, serverClosed = false, drained = false, passed = false;
  let nativeClient: Promise<unknown> | undefined;
  let parent: AbortController | undefined;
  const failures: unknown[] = [];
  async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
  try {
    const payer = '0x' + '11'.repeat(20), payee = '0x' + '22'.repeat(20);
    const token = '0x' + '33'.repeat(20), routerAddress = '0x' + '44'.repeat(20);
    const blockHash = '0x' + '55'.repeat(32), replacementHash = '0x' + '66'.repeat(32);
    const payment: Payment = { paymentId: '0x' + '77'.repeat(32), payer, payee, token,
      amount: '125000000', nonce: '0', deadline: '2000000000' };
    const { raw, hash: txHash } = signedSettlement(payment, '0x01', routerAddress, 0);
    const iface = new Interface([settleAbi,
      'event PaymentSettled(bytes32 indexed paymentId,address indexed payer,address indexed payee,address token,uint256 amount,uint256 nonce)']);
    const receipt = withFixtureLogsBloom({ hash: txHash, type: 2, index: 0, status: 1, blockNumber: 17, blockHash,
      gasUsed: 125_000n, gasPrice: 2n, cumulativeGasUsed: 125_000n, from: fixtureRelayer.address, to: routerAddress,
      logs: [{ address: routerAddress, transactionHash: txHash, transactionIndex: 0, index: 0, blockNumber: 17, blockHash,
        ...iface.encodeEventLog(iface.getEvent('PaymentSettled')!,
          [payment.paymentId, payer, payee, token, payment.amount, payment.nonce]) }] });
    const ledger = store = new Store(db);
    const paymentId = ledger.accept(payment, digest(payment, domain(31337, routerAddress)), '0x01').row.id;
    ledger.broadcast(paymentId, raw, txHash); ledger.finalize(paymentId, 17, blockHash);
    const originalJournal = JSON.stringify(ledger.journal(paymentId));
    const before = JSON.stringify({ row: ledger.get(paymentId), journal: ledger.journal(paymentId), audit: ledger.events() });
    let receiptReads = 0, blockReads = 0, invocations = 0, completed = false, posts = 0;
    const provider = {
      async getTransactionReceipt() {
        receiptReads++; receiptEntered.resolve(); await releaseReceipt.promise; return receipt;
      },
      async getBlock() {
        blockReads++;
        return { number: 17, hash: replacementHash, timestamp: 1_800_000_000,
          baseFeePerGas: 1n, gasUsed: 125_000n, gasLimit: 30_000_000n, transactions: [txHash] };
      }
    };
    const router = { interface: iface, connect() { return this; } };
    const service = new PaymentService(ledger, provider as unknown as JsonRpcProvider, fixtureRelayer,
      router, 31337, routerAddress);
    const scan = service.reconcile.bind(service);
    let report: Awaited<ReturnType<PaymentService['reconcile']>> | undefined;
    service.reconcile = () => {
      invocations++;
      return scan().then(result => { completed = true; report = result; return result; });
    };
    const apiKey = 'reconciliation-client-deadline-' + 'a'.repeat(32);
    const api = server = makeServer({ service, apiKey, port: 0, mode: 'rpc' });
    const clientClosed = deferred<boolean>();
    api.on('request', (req, res) => {
      if (req.method === 'POST' && req.url === '/api/reconcile') {
        posts++;
        res.once('close', () => clientClosed.resolve(res.writableFinished));
      }
    });
    api.listen(0, '127.0.0.1'); await within(once(api, 'listening'));
    const url = 'http://127.0.0.1:' + (api.address() as { port: number }).port;
    parent = new AbortController();
    let childSignal: AbortSignal | undefined;
    const request = requestReconciliation(signal => {
      childSignal = signal;
      nativeClient = (async () => {
        const response = await fetch(url + '/api/reconcile', { method: 'POST', signal,
          headers: { Authorization: 'Bearer ' + apiKey } });
        assert.equal(response.status, 200);
        return response.json();
      })();
      return nativeClient;
    }, parent.signal, 2000);
    const rejected = assert.rejects(request, { message: RECONCILIATION_TIMEOUT_MESSAGE });
    await within(receiptEntered.promise);
    assert.equal(completed, false);
    await within(rejected);
    assert.equal(childSignal?.aborted, true); assert.equal(parent.signal.aborted, false);
    assert.equal(await within(clientClosed.promise), false, 'The client must disconnect before a response completes');
    const nativeResult = await within(Promise.allSettled([nativeClient!]));
    assert.equal(nativeResult[0].status, 'rejected');
    assert.equal(completed, false, 'Ending the client wait must not pretend the server scan ended');
    assert.ok(JSON.stringify({ row: ledger.get(paymentId), journal: ledger.journal(paymentId), audit: ledger.events() }) === before,
      'The held server scan must preserve the complete committed checkpoint');
    const draining = api.drainRequests().then(() => { drained = true; });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
    assert.equal(drained, false, 'Server drain must still wait after the HTTP client disconnects');
    assert.deepEqual({ receiptReads, blockReads, invocations, posts }, { receiptReads: 1, blockReads: 0, invocations: 1, posts: 1 });
    releaseReceipt.resolve(); await within(draining);
    assert.equal(completed, true); assert.equal(drained, true);
    assert.equal(report?.checked, 1); assert.deepEqual(report?.exceptions, [paymentId]);
    assert.equal(report?.outstandingReviews, 1);
    assert.equal(ledger.get(paymentId)!.status, 'review');
    assert.ok(JSON.stringify(ledger.journal(paymentId)) === originalJournal, 'Review must retain the original journal');
    assert.equal(ledger.events().length, 4);
    assert.equal(ledger.events().filter(event => event.action === 'review').length, 1);
    assert.deepEqual({ receiptReads, blockReads, invocations, posts }, { receiptReads: 1, blockReads: 1, invocations: 1, posts: 1 });
    const after = JSON.stringify({ row: ledger.get(paymentId), journal: ledger.journal(paymentId), audit: ledger.events() });
    api.closeAllConnections();
    await within(new Promise<void>((done, fail) => api.close(error => error ? fail(error) : done()))); serverClosed = true;
    ledger.close(); storeClosed = true;
    const reopened = new Store(db);
    try {
      assert.ok(JSON.stringify({ row: reopened.get(paymentId), journal: reopened.journal(paymentId), audit: reopened.events() }) === after,
        'The late review, retained journal and audit must persist after all HTTP handlers close');
    } finally { reopened.close(); }
    t.diagnostic(JSON.stringify({ clientDeadlineMs: 2000, clientTimedOut: true, serverScanContinued: true,
      drainWaitedAfterDisconnect: true, requests: posts, receiptReads, blockReads,
      reviewAuditEntries: 1, journalEntries: 1, reopenedPersistence: true }));
    passed = true;
  } finally {
    releaseReceipt.resolve(); parent?.abort();
    if (server) {
      await cleanup(() => within(server!.drainRequests().then(() => { drained = true; })));
      await cleanup(() => server!.closeAllConnections());
      if (!serverClosed && server.listening) await cleanup(() => within(new Promise<void>((done, fail) =>
        server!.close(error => error ? fail(error) : done())).then(() => { serverClosed = true; })));
    }
    if (nativeClient) await cleanup(() => within(Promise.allSettled([nativeClient!])));
    if (store && !storeClosed && (!server || drained)) await cleanup(() => { store!.close(); storeClosed = true; });
    if (store && !storeClosed) failures.push(new Error('SQLite retained because reconciliation handlers did not finish'));
    if (passed && storeClosed && serverClosed && failures.length === 0) await cleanup(() => {
      assert.equal(dirname(directory), workRoot); assert.ok(basename(directory).startsWith(prefix));
      rmSync(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    });
    if (failures.length) throw new AggregateError(failures, 'Reconciliation client fixture cleanup failed');
  }
});
