import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { id, keccak256, Transaction, type TransactionReceipt } from 'ethers';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { domain, paymentKey, paymentTypes, type Payment } from '../src/payment.ts';
import { type RecordRow } from '../src/store.ts';
import { startCli, type CliHandle } from './fixtures/cli-server.ts';
import { rpcProxy } from './fixtures/rpc-proxy.ts';

interface Journal {
  payment_id: string; token: string; debit_account: string; credit_account: string;
  amount: string; tx_hash: string; block_number: number; block_hash: string;
}
interface Audit { sequence: number; payment_id: string; action: string; at: string; detail: string }
interface Projection {
  payments: RecordRow[]; journals: Journal[]; audit: Audit[];
  context: unknown[]; schema: unknown[]; sequence: { name: string; seq: number }[];
}
interface Checkpoint {
  pid: number; boundary: string; transactionOpen: boolean;
  payment: Pick<RecordRow, 'id' | 'status' | 'tx_hash' | 'block_number' | 'block_hash' | 'error'>;
  journal: Journal;
  counts: { journals: number; audit: number; targetSettledAudits: number;
    targetAcceptedAudits: number; targetPreparedAudits: number };
}

// Only the actual CLI writes financial data. Every parent connection is read-only.
class Reader {
  private readonly db: DatabaseSync;
  constructor(path: string) { this.db = new DatabaseSync(path, { readOnly: true }); }
  capture(): Projection {
    this.db.exec('BEGIN');
    try {
      const projection = {
        payments: this.db.prepare('SELECT * FROM payments ORDER BY rowid').all(),
        journals: this.db.prepare('SELECT * FROM journals ORDER BY rowid').all(),
        audit: this.db.prepare('SELECT * FROM audit ORDER BY sequence').all(),
        context: this.db.prepare('SELECT * FROM deployment_context ORDER BY singleton').all(),
        schema: this.db.prepare('SELECT type,name,tbl_name,rootpage,sql FROM sqlite_master ORDER BY type,name').all(),
        sequence: this.db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all()
      } as unknown as Projection;
      this.db.exec('COMMIT');
      return projection;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); }
}

async function within<T>(pending: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 20000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await within(Promise.resolve().then(check), Math.min(6000, deadline - performance.now()), label)) return;
    await new Promise<void>(resolvePause => setTimeout(resolvePause, 50));
  }
  assert.fail(label + ' timed out');
}
function same(actual: unknown, expected: unknown, label: string) {
  // A failing assertion must never print persisted signatures or signed bytes.
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), label);
}
function ownershipHeld(sidecar: string) {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sidecar, { readOnly: true });
    db.exec('PRAGMA busy_timeout=0');
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    return false;
  } catch (error) {
    const code = (error as { errcode?: unknown })?.errcode;
    if (typeof code === 'number' && [5, 6].includes(code & 255)) return true;
    throw new Error('Read-only database ownership observation failed');
  } finally { db?.close(); }
}
function actionCount(projection: Projection, paymentId: string, action: string) {
  return projection.audit.filter(row => row.payment_id === paymentId && row.action === action).length;
}

// The test-only preload suspends the real Store.finalize transaction immediately
// before SQLite COMMIT. This models process termination, not power loss or a reorg.
test('the actual RPC CLI rolls back an interrupted finalization and autonomously commits its original mined transaction once', {
  timeout: 120000
}, async t => {
  const children: CliHandle[] = [], closed = new Set<CliHandle>();
  const pendingRequests = new Set<Promise<unknown>>();
  const workRoot = resolve('../../work');
  let directory: string | undefined, reader: Reader | undefined;
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let chainStartup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let completed = false, cleaning = false;
  function track<T>(pending: Promise<T>) {
    pendingRequests.add(pending);
    void pending.finally(() => pendingRequests.delete(pending)).catch(() => {});
    return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 7000, 'Direct chain observation'); }
  function api(cli: CliHandle, path: string, body?: unknown) {
    return track((async () => {
      const response = await fetch(cli.url + '/api/' + path, {
        method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(7000),
        headers: { Authorization: 'Bearer ' + cli.apiKey, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() as any };
    })());
  }
  try {
    compile();
    // A startup timeout does not cancel deployment. Retain ownership of its
    // eventual result and close it if it arrives after cleanup has begun.
    chainStartup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started;
      return started;
    });
    // Cleanup also awaits this promise with a deadline; a later rejection must
    // remain observed even if that deadline has already expired.
    void chainStartup.catch(() => {});
    chain = await within(chainStartup, 20000, 'Local chain startup');
    assert.ok(chain, 'Local chain startup must finish before cleanup');
    proxy = await rpcProxy(chain.provider._getConnection().url);
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, 'cli-finalization-crash-test-'));
    const db = join(directory, 'journal.sqlite');
    const markerPath = join(directory, 'finalize-gate-checkpoint.json');
    const config = { db, rpc: proxy.url, key: chain.relayer.privateKey, router: String(chain.router.target),
      onSpawn: (handle: CliHandle) => {
        children.push(handle);
        void handle.exited.then(() => { closed.add(handle); });
      } };
    const latest = await rpc(chain.provider.getBlock('latest'));
    assert.ok(latest);
    const initialPayerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const initialPayeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const initialRelayerNonce = await rpc(chain.provider.getTransactionCount(chain.relayer.address, 'pending'));
    const initialPayerNativeNonce = await rpc(chain.provider.getTransactionCount(chain.payer.address, 'pending'));
    assert.equal(await rpc(chain.router.nonces(chain.payer.address)), 0n);
    async function signed(amount: string, nonce: string) {
      const payment: Payment = { paymentId: id(randomBytes(16).toString('hex')), payer: chain!.payer.address,
        payee: chain!.payee.address, token: String(chain!.token.target), amount, nonce,
        deadline: String(latest!.timestamp + 3600) };
      return { payment, signature: await chain!.payer.signTypedData(domain(31337, config.router), paymentTypes, payment) };
    }
    const historicalInput = await signed('1000000', '0'), targetInput = await signed('125000000', '1');
    const historicalId = paymentKey(historicalInput.payment), targetId = paymentKey(targetInput.payment);
    writeFileSync(join(directory, 'finalize-gate-target.json'), JSON.stringify({ paymentId: targetId }), { flag: 'wx', mode: 0o600 });
    const first = await startCli({ ...config, readiness: 'listener',
      preload: new URL('./fixtures/finalize-commit-gate.js', import.meta.url).href });
    const firstPid = first.child.pid;
    assert.ok(firstPid);
    reader = new Reader(db);
    const sidecar = realpathSync(db) + '.worker-lock.sqlite';
    const sidecarIdentity = statSync(sidecar, { bigint: true });
    assert.ok(ownershipHeld(sidecar), 'The actual CLI must hold database ownership');
    const sends = () => proxy!.calls.filter(call => call.method === 'eth_sendRawTransaction').length;
    async function accept(input: Awaited<ReturnType<typeof signed>>) {
      const accepted = await api(first, 'payments', input);
      assert.equal(accepted.status, 202);
      assert.equal(accepted.body.replay, false);
      assert.equal(accepted.body.payment.id, paymentKey(input.payment));
      for (const field of ['raw_tx', 'signature', 'fingerprint'])
        assert.ok(accepted.body.payment[field] === undefined, 'Accepted payment response exposed private fields');
    }

    // The preloaded process must commit an unrelated payment normally.
    await accept(historicalInput);
    await until(() => {
      const projection = reader!.capture();
      return projection.payments.find(row => row.id === historicalId)?.status === 'settled' &&
        projection.journals.length === 1 && projection.audit.length === 3;
    }, 'Historical negative gate control');
    const historical = reader.capture();
    assert.equal(existsSync(markerPath), false, 'The gate must skip unrelated finalization commits');
    assert.equal(sends(), 1);
    for (const action of ['accepted', 'broadcast-prepared', 'settled']) assert.equal(actionCount(historical, historicalId, action), 1);

    // confirm() first asks for a receipt, then broadcasts if absent. Arm the
    // receipt outage on the actual target send so that first lookup can proceed.
    let receiptFaultArmed = false;
    proxy.afterForward('eth_sendRawTransaction', () => {
      receiptFaultArmed = true;
      proxy!.fail('eth_getTransactionReceipt', 'http-503');
    });
    await accept(targetInput);
    await until(() => receiptFaultArmed && reader!.capture().payments.some(row => row.id === targetId && row.status === 'broadcast'),
      'Target durable broadcast and receipt outage');
    const original = reader.capture().payments.find(row => row.id === targetId)!;
    assert.ok(original.raw_tx && original.tx_hash, 'The CLI must persist the original signed transaction');
    const originalRaw = original.raw_tx, originalHash = original.tx_hash;
    assert.ok(keccak256(originalRaw) === originalHash, 'Persisted transaction hash must match its signed bytes');
    assert.equal(Transaction.from(originalRaw).nonce, initialRelayerNonce + 1);
    let receipt: TransactionReceipt | null = null;
    await until(async () => {
      receipt = await rpc(chain!.provider.getTransactionReceipt(originalHash));
      return receipt !== null;
    }, 'Direct mined target receipt');
    const minedReceipt = receipt as unknown as TransactionReceipt;
    assert.equal(minedReceipt.status, 1);
    assert.equal(minedReceipt.hash, originalHash);
    const canonical = await rpc(chain.provider.getBlock(minedReceipt.blockNumber));
    assert.ok(canonical && canonical.hash === minedReceipt.blockHash && canonical.transactions.includes(originalHash),
      'The direct provider must show canonical target inclusion');
    const broadcastCheckpoint = reader.capture();
    const broadcastText = JSON.stringify(broadcastCheckpoint);
    assert.equal(broadcastCheckpoint.payments.length, 2);
    assert.equal(broadcastCheckpoint.journals.length, 1);
    assert.equal(broadcastCheckpoint.audit.length, 5);
    same(broadcastCheckpoint.sequence, [{ name: 'audit', seq: 5 }], 'Broadcast audit sequence must be five');
    same(broadcastCheckpoint.payments.find(row => row.id === historicalId), historical.payments[0], 'Target preparation changed historical payment');
    same(broadcastCheckpoint.journals, historical.journals, 'Target preparation changed historical posting');
    same(broadcastCheckpoint.audit.filter(row => row.payment_id === historicalId), historical.audit, 'Target preparation changed historical audit');
    assert.equal(actionCount(broadcastCheckpoint, targetId, 'accepted'), 1);
    assert.equal(actionCount(broadcastCheckpoint, targetId, 'broadcast-prepared'), 1);
    assert.equal(actionCount(broadcastCheckpoint, targetId, 'settled'), 0);
    assert.equal(original.block_number, null); assert.equal(original.block_hash, null); assert.equal(original.error, null);
    assert.equal(existsSync(markerPath), false);
    assert.equal(sends(), 2);

    proxy.heal();
    await until(() => existsSync(markerPath), 'Actual finalization pre-COMMIT checkpoint');
    let checkpoint: Checkpoint;
    try { checkpoint = JSON.parse(readFileSync(markerPath, 'utf8')) as Checkpoint; }
    catch { throw new Error('Finalization checkpoint could not be read'); }
    assert.equal(checkpoint.pid, firstPid);
    assert.equal(checkpoint.boundary, 'before-finalization-commit');
    assert.equal(checkpoint.transactionOpen, true);
    same(checkpoint.payment, { id: targetId, status: 'settled', tx_hash: originalHash,
      block_number: minedReceipt.blockNumber, block_hash: minedReceipt.blockHash, error: null }, 'Child must see its uncommitted settled payment');
    const expectedJournal: Journal = { payment_id: targetId, token: targetInput.payment.token,
      debit_account: targetInput.payment.payer, credit_account: targetInput.payment.payee,
      amount: targetInput.payment.amount, tx_hash: originalHash,
      block_number: minedReceipt.blockNumber, block_hash: minedReceipt.blockHash };
    same(checkpoint.journal, expectedJournal, 'Child must see its complete uncommitted target journal');
    same(checkpoint.counts, { journals: 2, audit: 6, targetSettledAudits: 1,
      targetAcceptedAudits: 1, targetPreparedAudits: 1 }, 'Child must see one target settlement audit inside its transaction');
    assert.equal(first.child.exitCode, null); assert.equal(first.child.signalCode, null);
    assert.ok(ownershipHeld(sidecar), 'Ownership must remain held while finalization is suspended');
    assert.ok(JSON.stringify(reader.capture()) === broadcastText,
      'Independent reader must see exactly the committed broadcast checkpoint while COMMIT is suspended');

    async function assertChainUnchanged() {
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payee.address)), initialPayeeBalance + 126000000n);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payer.address)), initialPayerBalance - 126000000n);
      assert.equal(await rpc(chain!.router.nonces(chain!.payer.address)), 2n);
      assert.equal(await rpc(chain!.provider.getTransactionCount(chain!.relayer.address, 'pending')), initialRelayerNonce + 2);
      assert.equal(await rpc(chain!.provider.getTransactionCount(chain!.payer.address, 'pending')), initialPayerNativeNonce);
      assert.equal(sends(), 2, 'Recovery must not submit another native transaction');
    }
    await assertChainUnchanged();
    // Atomics.wait suspends the child event loop. No HTTP availability claim is
    // made while this synthetic checkpoint holds the open SQLite transaction.
    await first.kill();
    const terminated = await first.exited;
    assert.ok(terminated.signal === 'SIGKILL' || (terminated.code !== null && terminated.code !== 0), 'Expected abrupt CLI process termination');
    assert.ok(closed.has(first), 'The child close event must precede reopening the database');
    reader.close(); reader = new Reader(db);
    assert.ok(JSON.stringify(reader.capture()) === broadcastText,
      'Crash must roll back all finalization changes, including journal, audit and sequence allocation, before restart');
    assert.equal(ownershipHeld(sidecar), false, 'Process termination must release the OS ownership lock');
    assert.equal(statSync(sidecar, { bigint: true }).ino, sidecarIdentity.ino, 'Ownership sidecar must remain retained');

    // Restart the normal application with the same database, key and deployment;
    // no preload, parent Store writes, manual worker ticks or replacement send.
    const restarted = await startCli({ ...config, apiKey: first.apiKey });
    assert.notEqual(restarted.child.pid, firstPid);
    assert.ok(ownershipHeld(sidecar));
    await until(() => {
      const projection = reader!.capture();
      return projection.payments.find(row => row.id === targetId)?.status === 'settled' &&
        projection.journals.length === 2 && projection.audit.length === 6;
    }, 'Autonomous normal CLI finalization recovery');
    const settled = reader.capture(), recovered = settled.payments.find(row => row.id === targetId)!;
    assert.ok(recovered.raw_tx === originalRaw && recovered.tx_hash === originalHash, 'Recovery must retain the original signed bytes and hash');
    assert.equal(recovered.block_number, minedReceipt.blockNumber); assert.equal(recovered.block_hash, minedReceipt.blockHash);
    assert.equal(recovered.error, null);
    same(settled.journals.find(row => row.payment_id === targetId), expectedJournal, 'Recovered journal must match the original canonical receipt');
    same(settled.sequence, [{ name: 'audit', seq: 6 }], 'Interrupted finalization must not burn an audit sequence');
    same(settled.context, broadcastCheckpoint.context, 'Recovery changed deployment context');
    same(settled.schema, broadcastCheckpoint.schema, 'Recovery changed database schema');
    same(settled.payments.find(row => row.id === historicalId), historical.payments[0], 'Recovery changed historical payment');
    same(settled.journals.filter(row => row.payment_id === historicalId), historical.journals, 'Recovery changed historical journal');
    same(settled.audit.filter(row => row.payment_id === historicalId), historical.audit, 'Recovery changed historical audit');
    for (const paymentId of [historicalId, targetId]) for (const action of ['accepted', 'broadcast-prepared', 'settled'])
      assert.equal(actionCount(settled, paymentId, action), 1);
    assert.deepEqual(settled.audit.map(row => row.sequence), [1, 2, 3, 4, 5, 6]);
    await assertChainUnchanged();
    const settledText = JSON.stringify(settled);
    const replay = await api(restarted, 'payments', targetInput);
    assert.equal(replay.status, 200); assert.equal(replay.body.replay, true);
    assert.equal(replay.body.payment.id, targetId); assert.equal(replay.body.payment.status, 'settled');
    for (const field of ['raw_tx', 'signature', 'fingerprint'])
      assert.ok(replay.body.payment[field] === undefined, 'Replay response exposed private fields');
    const reconciliation = await api(restarted, 'reconcile', {});
    assert.equal(reconciliation.status, 200); assert.equal(reconciliation.body.checked, 2);
    assert.deepEqual(reconciliation.body.exceptions, []); assert.equal(reconciliation.body.outstandingReviews, 0);
    assert.ok(JSON.stringify(reader.capture()) === settledText, 'Authenticated replay and reconciliation must preserve the settled projection');
    await assertChainUnchanged();
    await restarted.kill(); await restarted.exited;
    reader.close(); reader = new Reader(db);
    assert.ok(JSON.stringify(reader.capture()) === settledText, 'The recovered settlement must persist after closing the replacement process');
    assert.equal(ownershipHeld(sidecar), false);
    t.diagnostic(JSON.stringify({ syntheticCheckpoint: 'before-finalization-commit', historicalNegativeControl: true,
      childTransactionOpen: true, uncommittedChildJournals: checkpoint.counts.journals,
      uncommittedChildAudit: checkpoint.counts.audit, committedReaderJournalsAtGate: broadcastCheckpoint.journals.length,
      committedReaderAuditAtGate: broadcastCheckpoint.audit.length, exactRollbackBeforeRestart: true,
      autonomousNormalRestart: true, settledPayments: 2, journals: 2, auditEvents: 6, nativeSends: sends(),
      targetSettlementAudits: actionCount(settled, targetId, 'settled'), reconciled: reconciliation.body.checked,
      reconciliationExceptions: reconciliation.body.exceptions.length, recoveredPersistence: true }));
    completed = true;
  } finally {
    cleaning = true;
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => child.kill());
    await cleanup(() => within(Promise.all(children.map(child => child.exited)), 6000, 'All CLI close events'));
    await cleanup(() => reader?.close());
    await cleanup(() => within(proxy?.close() ?? Promise.resolve(), 8000, 'Proxy cleanup'));
    await cleanup(() => within<unknown>(chainStartup ?? Promise.resolve(), 8000, 'Local chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Local chain cleanup'));
    await cleanup(() => within(Promise.allSettled([...pendingRequests]), 8000, 'Pending request cleanup'));
    // Retain evidence after any failure or unconfirmed child termination.
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => closed.has(child)), 'Do not remove database files before every child closes');
      const ownedDirectory = realpathSync(directory!);
      assert.equal(dirname(ownedDirectory), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot);
      assert.ok(ownedDirectory.startsWith(join(realpathSync(workRoot), 'cli-finalization-crash-test-')));
      rmSync(ownedDirectory, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Finalization crash resource cleanup failed');
  }
});
