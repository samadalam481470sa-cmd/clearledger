import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { id, keccak256, Transaction, type TransactionReceipt } from 'ethers';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { acquireDatabaseOwnership, DatabaseOwnershipError } from '../src/database-ownership.ts';
import { digest, domain, paymentKey, paymentTypes, type Payment } from '../src/payment.ts';
import { type RecordRow } from '../src/store.ts';
import { startCli, type CliHandle } from './fixtures/cli-server.ts';
import { rpcProxy } from './fixtures/rpc-proxy.ts';

const BUCKET_WINDOW_MS = 60000, RESTART_PHASE_BUDGET_MS = 45000, REQUEST_TIMEOUT_MS = 7000;
const DIRECTORY_PREFIX = 'cli-rate-limit-recovery-';
const PUBLIC_FIELDS = ['id', 'status', 'tx_hash', 'block_number', 'block_hash', 'error', 'created_at', 'updated_at', 'payment'].sort();
const PRIVATE_FIELDS = new Set(['raw_tx', 'rawTransaction', 'signature', 'fingerprint', 'payload',
  'privateKey', 'apiKey', 'stack', 'info', 'cause', 'request', 'response', 'shortMessage']);

function requireLive(cli: CliHandle) {
  assert.ok(cli.child.pid, 'Actual CLI has no process ID');
  assert.equal(cli.child.exitCode, null, 'Actual CLI exited during observation');
  assert.equal(cli.child.signalCode, null, 'Actual CLI was signalled during observation');
}
function requireExclusiveOwnership(db: string) {
  let unexpected: ReturnType<typeof acquireDatabaseOwnership>;
  try { unexpected = acquireDatabaseOwnership(db); }
  catch (error) {
    assert.ok(error instanceof DatabaseOwnershipError);
    assert.equal(error.message, 'Database is already owned by another ClearLedger RPC process');
    return;
  }
  unexpected.release();
  assert.fail('A live CLI allowed competing database ownership');
}
async function until(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 20000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
  }
  assert.fail(message);
}
async function within<T>(pending: Promise<T>, message: string, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

// Real production CLI writes; this connection only observes a coherent local
// projection. No service ticks, fabricated receipts, or direct SQL writes occur.
test('authenticated quota exhaustion and abrupt CLI restart retain a mined receipt-outage reservation', { timeout: 90000 }, async t => {
  compile();
  const workRoot = resolve('../../work'), children: CliHandle[] = [];
  const activeRequests = new Set<Promise<unknown>>(), controllers = new Set<AbortController>();
  const replies: string[] = [], privateValues: string[] = [];
  const authenticatedAttempts = new Map<CliHandle, number>();
  let directory: string | undefined, reader: DatabaseSync | undefined;
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let completed = false, healthAttempts = 0, unauthorizedAttempts = 0, maxBatchSize = 0;

  function assertRedacted(text: string, value: unknown) {
    for (const secret of privateValues) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), 'HTTP response exposed private evidence');
    function walk(node: unknown) {
      if (!node || typeof node !== 'object') return;
      for (const [key, child] of Object.entries(node)) {
        assert.ok(!PRIVATE_FIELDS.has(key), 'HTTP response exposed an unexpected private field');
        walk(child);
      }
    }
    walk(value);
  }
  function request(cli: CliHandle, path: string, input?: unknown, unauthorized = false) {
    if (path.startsWith('/api/')) {
      if (unauthorized) unauthorizedAttempts++;
      else authenticatedAttempts.set(cli, (authenticatedAttempts.get(cli) ?? 0) + 1);
    } else healthAttempts++;
    const controller = new AbortController(); controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const pending = (async () => {
      const response = await fetch(cli.url + path, {
        method: input === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + (unauthorized ? 'incorrect-ephemeral-token' : cli.apiKey), 'Content-Type': 'application/json' },
        body: input === undefined ? undefined : JSON.stringify(input), signal: controller.signal
      });
      const text = await response.text();
      let body: any;
      try { body = JSON.parse(text); } catch { throw new Error('CLI HTTP response was not JSON'); }
      replies.push(text); assertRedacted(text, body);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return { status: response.status, body };
    })();
    activeRequests.add(pending);
    void pending.finally(() => { clearTimeout(timer); controllers.delete(controller); activeRequests.delete(pending); }).catch(() => {});
    return pending;
  }
  async function batch(requests: Promise<unknown>[]) {
    maxBatchSize = Math.max(maxBatchSize, requests.length);
    assert.ok(requests.length <= 16, 'Reader batch exceeded sixteen clients');
    const results = await Promise.allSettled(requests);
    const failures = results.filter(result => result.status === 'rejected');
    assert.equal(failures.length, 0, 'A tracked authenticated reader failed');
  }
  function row(paymentId: string) {
    return reader!.prepare('SELECT * FROM payments WHERE id=?').get(paymentId) as unknown as RecordRow | undefined;
  }
  function snapshot() {
    reader!.exec('BEGIN');
    try {
      return JSON.stringify({ payments: reader!.prepare('SELECT rowid,* FROM payments ORDER BY rowid').all(),
        journals: reader!.prepare('SELECT rowid,* FROM journals ORDER BY rowid').all(),
        audit: reader!.prepare('SELECT * FROM audit ORDER BY sequence').all(),
        context: reader!.prepare('SELECT * FROM deployment_context ORDER BY singleton').all(),
        sequence: reader!.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(),
        schema: reader!.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all() });
    } finally { reader!.exec('COMMIT'); }
  }
  function assertPublic(value: any, expected: RecordRow) {
    assert.deepEqual(Object.keys(value).sort(), PUBLIC_FIELDS);
    assert.deepEqual(value, { id: expected.id, status: expected.status, tx_hash: expected.tx_hash,
      block_number: expected.block_number, block_hash: expected.block_hash, error: expected.error,
      created_at: expected.created_at, updated_at: expected.updated_at, payment: JSON.parse(expected.payload) });
  }
  try {
    chain = await localChain();
    proxy = await rpcProxy(chain.provider._getConnection().url);
    mkdirSync(workRoot, { recursive: true }); directory = mkdtempSync(join(workRoot, DIRECTORY_PREFIX));
    const db = join(directory, 'ledger.sqlite');
    const config = { db, rpc: proxy.url, key: chain.relayer.privateKey, router: await chain.router.getAddress(),
      onSpawn: (handle: CliHandle) => children.push(handle) };
    let cli = await startCli(config);
    const firstCli = cli, firstPid = cli.child.pid;
    privateValues.push(cli.apiKey, chain.admin.privateKey, chain.relayer.privateKey, chain.payer.privateKey, chain.payee.privateKey);
    requireLive(cli); requireExclusiveOwnership(db);
    reader = new DatabaseSync(db, { readOnly: true });
    const originalContext = JSON.stringify(reader.prepare('SELECT * FROM deployment_context').all());
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM deployment_context').get()!.count, 1);
    const sidecar = realpathSync(db) + '.worker-lock.sqlite', sidecarIdentity = statSync(sidecar, { bigint: true });
    const latest = await chain.provider.getBlock('latest'); assert.ok(latest);
    const initialPayerBalance = await chain.token.balanceOf(chain.payer.address);
    const initialPayeeBalance = await chain.token.balanceOf(chain.payee.address);
    const initialRelayerNonce = await chain.provider.getTransactionCount(chain.relayer.address, 'latest');
    const initialPayerNativeNonce = await chain.provider.getTransactionCount(chain.payer.address, 'latest');
    async function signed(amount: string, nonce: string) {
      const payment: Payment = { paymentId: id(randomBytes(16).toString('hex')), payer: chain!.payer.address,
        payee: chain!.payee.address, token: String(chain!.token.target), amount, nonce, deadline: String(latest!.timestamp + 3600) };
      const signature = await chain!.payer.signTypedData(domain(31337, config.router), paymentTypes, payment);
      privateValues.push(signature, digest(payment, domain(31337, config.router)));
      return { payment, signature };
    }
    const first = await signed('125000000', '0'), second = await signed('7000000', '1');
    const firstId = paymentKey(first.payment), secondId = paymentKey(second.payment);
    const lookupPath = '/api/payments/' + encodeURIComponent(firstId);
    const sends = () => proxy!.calls.filter(call => call.method === 'eth_sendRawTransaction');
    const receiptReads = () => proxy!.calls.filter(call => call.method === 'eth_getTransactionReceipt');
    let outageStarted: number | undefined;
    // The successful upstream send has already reached the genuine eager miner
    // before only subsequent receipt-containing HTTP exchanges begin failing.
    proxy.afterForward('eth_sendRawTransaction', () => {
      if (outageStarted !== undefined) return;
      proxy!.fail('eth_getTransactionReceipt', 'http-503'); outageStarted = performance.now();
    });
    const bucketStarted = performance.now(), bucketStartedWall = Date.now();
    function requireOriginalBucket() {
      assert.ok(performance.now() - bucketStarted < RESTART_PHASE_BUDGET_MS, 'Quota/restart phase exceeded its 45-second budget');
      assert.ok(Date.now() - bucketStartedWall < BUCKET_WINDOW_MS, 'Original rate bucket could already have expired');
    }
    for (const input of [first, second]) {
      const accepted = await request(cli, '/api/payments', input);
      assert.equal(accepted.status, 202); assert.deepEqual(Object.keys(accepted.body).sort(), ['payment', 'replay']);
      assert.equal(accepted.body.replay, false);
      assert.deepEqual(Object.keys(accepted.body.payment).sort(), PUBLIC_FIELDS);
      assert.equal(accepted.body.payment.id, paymentKey(input.payment));
      assert.deepEqual(accepted.body.payment.payment, input.payment);
      assert.equal(accepted.body.payment.status, 'queued'); assert.equal(accepted.body.payment.tx_hash, null);
      assert.equal(accepted.body.payment.block_number, null); assert.equal(accepted.body.payment.block_hash, null);
      assert.equal(accepted.body.payment.error, null);
      assert.equal(typeof accepted.body.payment.created_at, 'string');
      assert.equal(accepted.body.payment.updated_at, accepted.body.payment.created_at);
    }
    assert.equal(authenticatedAttempts.get(firstCli), 2);
    await until(async () => {
      requireLive(cli); requireOriginalBucket();
      const firstRow = row(firstId), secondRow = row(secondId);
      return outageStarted !== undefined && firstRow?.status === 'broadcast' && !!firstRow.raw_tx && !!firstRow.tx_hash &&
        secondRow?.status === 'queued' && secondRow.raw_tx === null && secondRow.tx_hash === null &&
        (await chain!.provider.getTransactionReceipt(firstRow.tx_hash))?.status === 1;
    }, 'A genuine mined reservation and unsigned successor were not retained');
    const reserved = row(firstId)!;
    assert.ok(reserved.raw_tx && reserved.tx_hash);
    const originalRaw = reserved.raw_tx, originalHash = reserved.tx_hash;
    privateValues.push(originalRaw);
    assert.equal(keccak256(originalRaw), originalHash);
    assert.equal(Transaction.from(originalRaw).nonce, initialRelayerNonce);
    const genuineReceipt = await chain.provider.getTransactionReceipt(originalHash);
    assert.ok(genuineReceipt?.status === 1); assert.equal(genuineReceipt.hash, originalHash);
    assert.equal(sends().length, 1); assert.ok(sends()[0].params?.[0] === originalRaw);
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM journals').get()!.count, 0);
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM audit').get()!.count, 3);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeBalance + 125000000n);
    assert.equal(await chain.router.nonces(chain.payer.address), 1n);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'latest'), initialRelayerNonce + 1);
    const retained = snapshot();

    // Two POSTs consume the first two slots. Exactly 238 lookup GETs fill
    // the fixed 240-request bucket; three serial GETs then cross that boundary.
    let successfulLookups = 0;
    for (let offset = 0; offset < 238; offset += 16) {
      requireOriginalBucket(); requireLive(cli);
      await batch(Array.from({ length: Math.min(16, 238 - offset) }, async () => {
        const reply = await request(cli, lookupPath);
        assert.equal(reply.status, 200); assertPublic(reply.body, reserved); successfulLookups++;
      }));
    }
    assert.equal(successfulLookups, 238);
    for (let attempt = 0; attempt < 3; attempt++) {
      const limited = await request(cli, lookupPath);
      assert.equal(limited.status, 429); assert.deepEqual(limited.body, { error: 'Rate limit exceeded' });
    }
    assert.equal(authenticatedAttempts.get(firstCli), 243);
    const quotaReachedMs = performance.now() - bucketStarted;
    const unauthorized = await request(cli, lookupPath, undefined, true);
    assert.equal(unauthorized.status, 401); assert.deepEqual(unauthorized.body, { error: 'Bearer token required' });
    assert.equal(authenticatedAttempts.get(firstCli), 243); assert.equal(unauthorizedAttempts, 1);
    const postQuotaReceiptBaseline = receiptReads().length;
    await until(() => {
      requireLive(cli); requireOriginalBucket();
      assert.ok(snapshot() === retained, 'Quota exhaustion changed the original financial projection');
      assert.equal(sends().length, 1);
      return receiptReads().length >= postQuotaReceiptBaseline + 2;
    }, 'Worker stopped autonomously checking receipts after HTTP quota exhaustion');
    const freshFailedReceiptReads = receiptReads().length - postQuotaReceiptBaseline;
    await until(async () => {
      requireOriginalBucket(); requireLive(cli);
      const health = await request(cli, '/healthz');
      if (health.status === 503) {
        assert.deepEqual(health.body, { error: 'Upstream RPC unavailable; check payment history before retrying' });
        return false;
      }
      assert.equal(health.status, 200); assert.deepEqual(health.body, { status: 'ok', mode: 'rpc' }); return true;
    }, 'Quota-exempt health endpoint did not remain usable', 5000);
    await Promise.allSettled([...activeRequests]); assert.equal(activeRequests.size, 0);
    requireExclusiveOwnership(db); assert.ok(snapshot() === retained);
    await cli.kill();
    const crashed = await cli.exited;
    assert.ok(crashed.signal === 'SIGKILL' || (process.platform === 'win32' && crashed.code !== null && crashed.code !== 0), 'CLI did not confirm abrupt termination');
    reader.close(); reader = new DatabaseSync(db, { readOnly: true });
    assert.ok(snapshot() === retained, 'Confirmed crash/reopen changed the original reservation');
    const released = acquireDatabaseOwnership(db); released.release();
    assert.ok(snapshot() === retained, 'Ownership release probe changed the financial projection');
    cli = await startCli({ ...config, apiKey: firstCli.apiKey });
    requireLive(cli); assert.notEqual(cli.child.pid, firstPid); requireExclusiveOwnership(db);
    assert.ok(snapshot() === retained, 'Unhealed CLI restart changed the original reservation');
    const fresh = await request(cli, lookupPath);
    assert.equal(fresh.status, 200); assertPublic(fresh.body, reserved);
    requireOriginalBucket();
    const restartLookupMs = performance.now() - bucketStarted;
    assert.equal(authenticatedAttempts.get(cli), 1);
    assert.ok(snapshot() === retained, 'Fresh process quota reset changed retained evidence');
    assert.equal(sends().length, 1);
    assert.equal(JSON.stringify(reader.prepare('SELECT * FROM deployment_context').all()), originalContext);
    const retainedSidecar = statSync(sidecar, { bigint: true });
    assert.equal(retainedSidecar.dev, sidecarIdentity.dev); assert.equal(retainedSidecar.ino, sidecarIdentity.ino);
    t.diagnostic(JSON.stringify({ phase: 'quota-and-unhealed-restart', acceptedPosts: 2, authenticatedLookupGets: 241,
      successfulLookups, limitedLookups: 3, unauthorizedAtCap: unauthorizedAttempts, maximumReaderBatch: maxBatchSize,
      firstProcessAuthenticatedAttempts: authenticatedAttempts.get(firstCli), healthAttempts, quotaReachedMs,
      freshFailedReceiptReads, firstPid, restartedPid: cli.child.pid, requestedCrashSignal: 'SIGKILL',
      crashExitCode: crashed.code, crashExitSignal: crashed.signal, restartLookupMs,
      restartPhaseBudgetMs: RESTART_PHASE_BUDGET_MS, originalBucketWindowMs: BUCKET_WINDOW_MS,
      checkpointRetainedAcrossHandoff: true, originalMinedReceipt: true, nativeSendsBeforeHealing: sends().length }));

    proxy.heal();
    await until(() => { requireLive(cli); return row(firstId)?.status === 'settled' && row(secondId)?.status === 'settled'; },
      'Restarted CLI did not autonomously settle both original authorizations');
    const firstSettled = row(firstId)!, secondSettled = row(secondId)!;
    assert.ok(firstSettled.raw_tx === originalRaw && firstSettled.tx_hash === originalHash, 'Recovery replaced the original reservation');
    assert.ok(secondSettled.raw_tx && secondSettled.tx_hash); privateValues.push(secondSettled.raw_tx);
    assert.equal(keccak256(secondSettled.raw_tx), secondSettled.tx_hash);
    assert.equal(Transaction.from(secondSettled.raw_tx).nonce, initialRelayerNonce + 1);
    assert.equal(sends().length, 2);
    assert.ok(sends()[0].params?.[0] === originalRaw && sends()[1].params?.[0] === secondSettled.raw_tx, 'Recovery sent unexpected signed bytes');
    for (const settled of [firstSettled, secondSettled]) {
      const receipt: TransactionReceipt | null = await chain.provider.getTransactionReceipt(settled.tx_hash!); assert.ok(receipt?.status === 1);
      assert.equal(settled.block_number, receipt.blockNumber); assert.equal(settled.block_hash, receipt.blockHash);
      const journal: Record<string, unknown> = reader.prepare('SELECT * FROM journals WHERE payment_id=?').get(settled.id)!;
      assert.equal(journal.tx_hash, settled.tx_hash); assert.equal(journal.amount, JSON.parse(settled.payload).amount);
      assert.equal(journal.block_number, receipt.blockNumber); assert.equal(journal.block_hash, receipt.blockHash);
      for (const action of ['accepted', 'broadcast-prepared', 'settled'])
        assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM audit WHERE payment_id=? AND action=?').get(settled.id, action)!.count, 1);
    }
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM payments').get()!.count, 2);
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM journals').get()!.count, 2);
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM audit').get()!.count, 6);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeBalance + 132000000n);
    assert.equal(await chain.token.balanceOf(chain.payer.address), initialPayerBalance - 132000000n);
    assert.equal(await chain.router.nonces(chain.payer.address), 2n);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'latest'), initialRelayerNonce + 2);
    assert.equal(await chain.provider.getTransactionCount(chain.payer.address, 'latest'), initialPayerNativeNonce);
    const settledCheckpoint = snapshot();
    const reconcile = await request(cli, '/api/reconcile', {});
    assert.equal(reconcile.status, 200); assert.equal(reconcile.body.checked, 2);
    assert.deepEqual(reconcile.body.exceptions, []); assert.equal(reconcile.body.outstandingReviews, 0);
    for (const input of [first, second]) {
      const replay = await request(cli, '/api/payments', input);
      assert.equal(replay.status, 200); assert.equal(replay.body.replay, true); assertPublic(replay.body.payment, row(paymentKey(input.payment))!);
    }
    assert.equal(authenticatedAttempts.get(cli), 4);
    assert.ok(snapshot() === settledCheckpoint, 'Reconciliation/replay changed the settled financial projection');
    assert.equal(sends().length, 2);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'latest'), initialRelayerNonce + 2);
    for (const text of replies) assertRedacted(text, JSON.parse(text));
    await Promise.allSettled([...activeRequests]); assert.equal(activeRequests.size, 0);
    await cli.kill(); await cli.exited;
    const finalLease = acquireDatabaseOwnership(db); finalLease.release();
    assert.ok(snapshot() === settledCheckpoint, 'Final process stop changed settled evidence');
    t.diagnostic(JSON.stringify({ phase: 'healed-and-replayed', settledPayments: 2, journalRows: 2, auditRows: 6,
      nativeSends: sends().length, nativeNoncesConsumed: 2, reconciled: 2, reconciliationExceptions: 0,
      originalRawAndHashRetained: true, replayCheckpointStable: true, trackedResponses: replies.length,
      restartedProcessAuthenticatedAttempts: authenticatedAttempts.get(cli), allClientsDrained: activeRequests.size === 0 }));
    completed = true;
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled([...activeRequests]);
    const failures: unknown[] = [];
    let childrenClosed = true;
    for (const child of children) {
      try { await child.kill(); await within(child.exited, 'CLI cleanup did not confirm child close'); }
      catch (error) {
        failures.push(error); childrenClosed = false;
        // Keep the ledger when termination is unconfirmed, but detach only
        // this registered test child and its pipes so cleanup cannot hang CI.
        child.child.unref(); child.child.stdout?.destroy(); child.child.stderr?.destroy();
      }
    }
    for (const close of [() => reader?.close(), () => proxy ? within(proxy.close(), 'Receipt proxy cleanup timed out') : undefined,
      () => chain ? within(chain.close(), 'Native chain cleanup timed out') : undefined]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (completed && childrenClosed && failures.length === 0 && directory) {
      const target = realpathSync(directory), expectedParent = realpathSync(workRoot);
      assert.equal(dirname(target), expectedParent); assert.ok(basename(target).startsWith(DIRECTORY_PREFIX));
      rmSync(target, { recursive: true, force: true });
    }
    if (failures.length) throw new AggregateError(failures, 'Rate-limit recovery fixture cleanup failed');
  }
});
