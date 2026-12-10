import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { id, keccak256, Transaction, type TransactionReceipt } from 'ethers';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { domain, paymentKey, paymentTypes, type Payment } from '../src/payment.ts';
import type { RecordRow } from '../src/store.ts';
import { startCli, type CliHandle } from './fixtures/cli-server.ts';
import { rpcProxy } from './fixtures/rpc-proxy.ts';

// The actual RPC CLI owns all writes. This connection only observes its ledger.
class Projection {
  private readonly db: DatabaseSync;
  constructor(path: string) { this.db = new DatabaseSync(path, { readOnly: true }); }
  get(key: string) { return this.db.prepare('SELECT * FROM payments WHERE id=?').get(key) as unknown as RecordRow | undefined; }
  journals() { return this.db.prepare('SELECT * FROM journals ORDER BY rowid').all(); }
  events() { return this.db.prepare('SELECT * FROM audit ORDER BY sequence').all(); }
  dataVersion() { return this.db.prepare('PRAGMA data_version').get()!.data_version; }
  snapshot() {
    const queries = {
      schema: 'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name',
      payments: 'SELECT rowid,* FROM payments ORDER BY rowid',
      journals: 'SELECT rowid,* FROM journals ORDER BY rowid',
      audit: 'SELECT * FROM audit ORDER BY sequence',
      context: 'SELECT * FROM deployment_context ORDER BY singleton',
      sequence: 'SELECT * FROM sqlite_sequence ORDER BY name'
    };
    const rows = Object.fromEntries(Object.entries(queries).map(([name, sql]) => {
      const query = this.db.prepare(sql);
      query.setReadBigInts(true);
      return [name, query.all()];
    }));
    return createHash('sha256').update(JSON.stringify(rows, (_, value) =>
      typeof value === 'bigint' ? { sqliteInteger: value.toString() } : value)).digest('hex');
  }
  transactionalSnapshot() {
    this.db.exec('BEGIN');
    try { const digest = this.snapshot(); this.db.exec('COMMIT'); return digest; }
    catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); }
}
async function until(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 20000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  assert.fail(message);
}
async function api(cli: CliHandle, path: string, body?: unknown) {
  return fetch(cli.url + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + cli.apiKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(7000)
  });
}

test('the actual RPC CLI recovers the same reserved transaction after its mined block is replaced', {
  timeout: 90000
}, async t => {
  compile();
  const children: CliHandle[] = [];
  const workRoot = resolve('../../work');
  let directory: string | undefined, reader: Projection | undefined;
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let completed = false;
  try {
    chain = await localChain();
    proxy = await rpcProxy(chain.provider._getConnection().url);
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, 'cli-reorg-recovery-'));
    const db = join(directory, 'journal.sqlite');
    const config = {
      db, rpc: proxy.url, key: chain.relayer.privateKey, router: String(chain.router.target),
      onSpawn: (handle: CliHandle) => { children.push(handle); }
    };
    let cli = await startCli(config);
    const originalPid = cli.child.pid;
    const beforeBlock = await chain.provider.getBlock('latest');
    assert.ok(beforeBlock);
    const initialPayerTokens = await chain.token.balanceOf(chain.payer.address);
    const initialPayeeTokens = await chain.token.balanceOf(chain.payee.address);
    const initialRelayerBalance = await chain.provider.getBalance(chain.relayer.address);
    const initialRelayerNonce = await chain.provider.getTransactionCount(chain.relayer.address, 'pending');
    const initialPayerNativeNonce = await chain.provider.getTransactionCount(chain.payer.address, 'pending');
    const initialPaymentNonce = await chain.router.nonces(chain.payer.address);
    assert.equal(initialPaymentNonce, 0n);
    const chainSnapshot = await chain.provider.send('evm_snapshot', []);
    async function signed(amount: string, nonce: string) {
      const payment: Payment = {
        paymentId: id(randomBytes(16).toString('hex')), payer: chain!.payer.address,
        payee: chain!.payee.address, token: String(chain!.token.target), amount, nonce,
        deadline: String(beforeBlock!.timestamp + 3600)
      };
      return { payment, signature: await chain!.payer.signTypedData(domain(31337, config.router), paymentTypes, payment) };
    }
    const firstInput = await signed('125000000', '0');
    const secondInput = await signed('7000000', '1');
    const firstId = paymentKey(firstInput.payment), secondId = paymentKey(secondInput.payment);
    const sends = () => proxy!.calls.filter(call => call.method === 'eth_sendRawTransaction');
    const receiptAttempts = () => proxy!.calls.filter(call => call.method === 'eth_getTransactionReceipt').length;
    let receiptFaultActivated = false;
    proxy.fail('eth_sendRawTransaction', 'forward-then-drop', 1);
    proxy.afterForward('eth_sendRawTransaction', () => {
      if (!receiptFaultActivated) {
        receiptFaultActivated = true;
        proxy!.fail('eth_getTransactionReceipt', 'http-503');
      }
    });
    let acceptance503Retries = 0;
    async function acceptSameIntent(input: typeof firstInput) {
      const deadline = performance.now() + 15000;
      for (let attempt = 0; attempt < 100 && performance.now() < deadline; attempt++) {
        const response = await api(cli, 'payments', input);
        const body = await response.json() as { replay?: boolean; payment?: { id: string }; error?: string };
        if (response.status === 202 || response.status === 200) {
          assert.equal(body.replay, response.status === 200);
          assert.equal(body.payment?.id, paymentKey(input.payment));
          return;
        }
        // Ethers may batch authorization verification with a failed receipt read.
        // Retry only the same signed intent after the fixed public outage result.
        assert.equal(response.status, 503, 'Only the fixed RPC-unavailable response may be retried');
        assert.deepEqual(body, { error: 'Upstream RPC unavailable; check payment history before retrying' });
        acceptance503Retries++;
        await new Promise(resolvePause => setTimeout(resolvePause, 100));
      }
      throw new Error('The identical payment intent did not become accepted within its retry bound');
    }
    await acceptSameIntent(firstInput);
    await acceptSameIntent(secondInput);
    reader = new Projection(db);
    await until(() => receiptFaultActivated && reader!.get(firstId)?.status === 'broadcast',
      'The CLI did not reserve the first mined transaction');
    const reservation = reader.get(firstId)!;
    assert.ok(reservation.raw_tx && reservation.tx_hash);
    const originalRaw = reservation.raw_tx, originalHash = reservation.tx_hash;
    const firstNativeNonce = Transaction.from(originalRaw).nonce;
    assert.equal(firstNativeNonce, initialRelayerNonce);
    assert.equal(keccak256(originalRaw), originalHash);
    await until(async () => (await chain!.provider.getTransactionReceipt(originalHash))?.status === 1,
      'The original forwarded transaction did not mine');
    const oldReceipt = await chain.provider.getTransactionReceipt(originalHash);
    assert.ok(oldReceipt?.status === 1);
    const oldBlock = await chain.provider.getBlock(oldReceipt.blockNumber);
    assert.ok(oldBlock);
    assert.equal(oldBlock.hash, oldReceipt.blockHash);
    assert.equal(oldBlock.number, beforeBlock.number + 1);
    assert.equal(oldBlock.transactions[oldReceipt.index], originalHash);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeTokens + 125000000n);
    assert.equal(await chain.router.nonces(chain.payer.address), 1n);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'pending'), firstNativeNonce + 1);

    const heldProjection = reader.snapshot();
    function assertReservation() {
      assert.equal(reader!.get(firstId)!.status, 'broadcast');
      assert.ok(reader!.get(firstId)!.raw_tx === originalRaw, 'The saved signed transaction changed');
      assert.equal(reader!.get(firstId)!.tx_hash, originalHash);
      const queued = reader!.get(secondId)!;
      assert.equal(queued.status, 'queued');
      assert.equal(queued.raw_tx, null);
      assert.equal(queued.tx_hash, null);
      assert.equal(reader!.journals().length, 0);
      assert.equal(reader!.events().length, 3);
      assert.ok(reader!.snapshot() === heldProjection, 'The held ledger projection changed');
      assert.equal(sends().length, 1);
      assert.ok(sends()[0].params?.[0] === originalRaw, 'The proxy received different signed bytes');
    }
    assertReservation();
    const beforeKillAttempts = receiptAttempts();
    await until(() => {
      assertReservation();
      return receiptAttempts() > beforeKillAttempts;
    }, 'The live CLI did not attempt a receipt lookup under the fault');
    await cli.kill();
    const stopped = await cli.exited;
    assert.ok(stopped.signal === 'SIGKILL' || (stopped.code !== null && stopped.code !== 0));
    reader.close();
    reader = new Projection(db);
    assertReservation();

    assert.equal(await chain.provider.send('evm_revert', [chainSnapshot]), true);
    await chain.provider.send('evm_increaseTime', [1]);
    await chain.provider.send('evm_mine', []);
    const replacement = await chain.provider.getBlock(oldReceipt.blockNumber);
    assert.ok(replacement);
    assert.equal(replacement.transactions.length, 0);
    assert.notEqual(replacement.hash, oldBlock.hash);
    const erasedBlockLookup = await chain.provider.send('eth_getBlockByHash', [oldBlock.hash, false]) as { hash: string } | null;
    // Ganache can retain an old-hash alias pointing at the replacement block.
    // Its canonical height, transaction absence and restored state prove the rollback.
    if (erasedBlockLookup) assert.equal(erasedBlockLookup.hash, replacement.hash);
    assert.equal(await chain.provider.getTransactionReceipt(originalHash), null);
    assert.equal(await chain.provider.getTransaction(originalHash), null);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeTokens);
    assert.equal(await chain.token.balanceOf(chain.payer.address), initialPayerTokens);
    assert.equal(await chain.router.nonces(chain.payer.address), initialPaymentNonce);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'pending'), initialRelayerNonce);
    assert.equal(await chain.provider.getTransactionCount(chain.payer.address, 'pending'), initialPayerNativeNonce);
    assert.equal(await chain.provider.getBalance(chain.relayer.address), initialRelayerBalance);
    assertReservation();

    cli = await startCli({ ...config, apiKey: cli.apiKey });
    assert.notEqual(cli.child.pid, originalPid);
    assertReservation();
    const restartVersion = reader.dataVersion(), afterReadyAttempts = receiptAttempts();
    await until(() => {
      assert.equal(cli.child.exitCode, null);
      assert.equal(cli.child.signalCode, null);
      assertReservation();
      assert.equal(reader!.dataVersion(), restartVersion, 'The restarted CLI committed while receipt reads were unavailable');
      return receiptAttempts() - afterReadyAttempts >= 4;
    }, 'The restarted CLI did not make four receipt attempts under the fault');
    const restartReceiptAttempts = receiptAttempts() - afterReadyAttempts;
    assert.equal(await chain.provider.getTransactionReceipt(originalHash), null);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeTokens);

    proxy.heal();
    await until(() => reader!.get(firstId)?.status === 'settled' && reader!.get(secondId)?.status === 'settled',
      'The restarted CLI did not recover both authorizations after the chain replacement');
    const recovered = reader.get(firstId)!, successor = reader.get(secondId)!;
    assert.ok(recovered.raw_tx === originalRaw && recovered.tx_hash === originalHash,
      'Recovery changed the original signed transaction');
    for (const field of ['payload', 'signature', 'fingerprint'] as const)
      assert.ok(recovered[field] === reservation[field], 'Recovery changed saved authorization evidence');
    assert.ok(successor.raw_tx && successor.tx_hash);
    assert.equal(keccak256(successor.raw_tx), successor.tx_hash);
    assert.equal(Transaction.from(successor.raw_tx).nonce, firstNativeNonce + 1);
    const newReceipt = await chain.provider.getTransactionReceipt(originalHash);
    assert.ok(newReceipt?.status === 1);
    assert.notEqual(newReceipt.blockHash, oldReceipt.blockHash);
    assert.ok(newReceipt.blockNumber > replacement.number);
    for (const row of [recovered, successor]) {
      const receipt: TransactionReceipt | null = await chain.provider.getTransactionReceipt(row.tx_hash!);
      assert.ok(receipt?.status === 1);
      const canonical = await chain.provider.getBlock(receipt.blockNumber);
      assert.ok(canonical);
      assert.equal(canonical.hash, receipt.blockHash);
      assert.equal(canonical.transactions[receipt.index], row.tx_hash);
      assert.equal(row.block_number, receipt.blockNumber);
      assert.equal(row.block_hash, receipt.blockHash);
      const journal: Record<string, SQLOutputValue> | undefined =
        reader.journals().find(entry => entry.payment_id === row.id);
      assert.ok(journal);
      assert.equal(journal.tx_hash, receipt.hash);
      assert.equal(journal.block_number, receipt.blockNumber);
      assert.equal(journal.block_hash, receipt.blockHash);
    }
    assert.equal(reader.journals().length, 2);
    assert.equal(reader.events().length, 6);
    for (const paymentId of [firstId, secondId]) for (const action of ['accepted', 'broadcast-prepared', 'settled'])
      assert.equal(reader.events().filter(event => event.payment_id === paymentId && event.action === action).length, 1);
    assert.equal(await chain.token.balanceOf(chain.payee.address), initialPayeeTokens + 132000000n);
    assert.equal(await chain.token.balanceOf(chain.payer.address), initialPayerTokens - 132000000n);
    assert.equal(await chain.router.nonces(chain.payer.address), 2n);
    assert.equal(await chain.provider.getTransactionCount(chain.relayer.address, 'pending'), firstNativeNonce + 2);
    assert.equal(await chain.provider.getTransactionCount(chain.payer.address, 'pending'), initialPayerNativeNonce);
    assert.equal(sends().length, 3);
    assert.ok(sends()[0].params?.[0] === originalRaw && sends()[1].params?.[0] === originalRaw &&
      sends()[2].params?.[0] === successor.raw_tx, 'Recovery sent unexpected transaction bytes');
    for (const input of [firstInput, secondInput]) {
      const response = await api(cli, 'payments', input);
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { replay: boolean }).replay, true);
    }
    const response = await api(cli, 'reconcile', {});
    assert.equal(response.status, 200);
    const reconciliation = await response.json() as { checked: number; exceptions: string[] };
    assert.equal(reconciliation.checked, 2);
    assert.deepEqual(reconciliation.exceptions, []);
    assert.equal(reader.journals().length, 2);
    assert.equal(reader.events().length, 6);
    assert.equal(sends().length, 3);
    const oldHeight = await chain.provider.getBlock(oldReceipt.blockNumber);
    assert.equal(oldHeight?.hash, replacement.hash);
    assert.equal(oldHeight.transactions.length, 0);
    const finalOldHashLookup = await chain.provider.send('eth_getBlockByHash', [oldBlock.hash, false]) as { hash: string } | null;
    if (finalOldHashLookup) assert.equal(finalOldHashLookup.hash, replacement.hash);
    t.diagnostic(JSON.stringify({
      originalBlock: oldReceipt.blockNumber, replacementBlock: replacement.number,
      recoveredBlock: newReceipt.blockNumber, originalReceiptAbsentAfterRevert: true,
      oldHashAliasesReplacement: erasedBlockLookup !== null, acceptance503Retries,
      restartReceiptAttempts, serviceSendAttempts: sends().length, distinctTransactions: 2,
      settledPayments: 2, journalRows: 2, reconciliationChecked: reconciliation.checked
    }));
    completed = true;
  } finally {
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const cli of children) await cleanup(() => cli.kill());
    await cleanup(() => reader?.close());
    await cleanup(() => proxy?.close());
    await cleanup(() => chain?.close());
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(cli => cli.child.exitCode !== null || cli.child.signalCode !== null));
      assert.equal(dirname(resolve(directory!)), workRoot);
      assert.ok(directory!.startsWith(join(workRoot, 'cli-reorg-recovery-')));
      rmSync(directory!, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'CLI chain replacement resource cleanup failed');
  }
});


async function within<T>(pending: Promise<T>, label: string, timeoutMs = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

test('the live RPC CLI rejects an in-flight stale receipt after its canonical block is replaced and recovers on the new branch', {
  timeout: 120000
}, async t => {
  compile();
  const children: CliHandle[] = [], workRoot = resolve('../../work'), prefix = 'cli-inflight-reorg-';
  let directory: string | undefined, reader: Projection | undefined;
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let completed = false;
  try {
    const local = chain = await localChain();
    const relay = proxy = await rpcProxy(local.provider._getConnection().url);
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, prefix));
    const db = join(directory, 'journal.sqlite');
    const config = { db, rpc: relay.url, key: local.relayer.privateKey, router: String(local.router.target),
      confirmations: 2, onSpawn: (handle: CliHandle) => { children.push(handle); } };
    // Keep the first reservation unresolved until both intents have been accepted.
    // These early attempts are dropped before forwarding and counted separately.
    relay.fail('eth_sendRawTransaction', 'drop');
    const cli = await startCli(config), originalPid = cli.child.pid;
    function live() {
      assert.ok(originalPid && cli.child.pid === originalPid, 'The original CLI identity must remain unchanged');
      assert.equal(cli.child.exitCode, null); assert.equal(cli.child.signalCode, null);
      assert.equal(children.length, 1, 'This control must not start a replacement CLI');
    }
    const beforeBlock = await local.provider.getBlock('latest'); assert.ok(beforeBlock);
    const initial = {
      payerTokens: await local.token.balanceOf(local.payer.address) as bigint,
      payeeTokens: await local.token.balanceOf(local.payee.address) as bigint,
      relayerBalance: await local.provider.getBalance(local.relayer.address),
      payerBalance: await local.provider.getBalance(local.payer.address),
      relayerNonce: await local.provider.getTransactionCount(local.relayer.address, 'pending'),
      payerNonce: await local.provider.getTransactionCount(local.payer.address, 'pending'),
      paymentNonce: await local.router.nonces(local.payer.address) as bigint
    };
    assert.equal(initial.paymentNonce, 0n);
    const chainSnapshot = await local.provider.send('evm_snapshot', []);
    async function signed(amount: string, nonce: string) {
      const payment: Payment = { paymentId: id(randomBytes(16).toString('hex')), payer: local.payer.address,
        payee: local.payee.address, token: String(local.token.target), amount, nonce,
        deadline: String(beforeBlock!.timestamp + 3600) };
      return { payment, signature: await local.payer.signTypedData(domain(31337, config.router), paymentTypes, payment) };
    }
    const firstInput = await signed('125000000', '0'), secondInput = await signed('7000000', '1');
    let acceptance503Retries = 0;
    async function accept(input: typeof firstInput) {
      const deadline = performance.now() + 15000;
      while (performance.now() < deadline) {
        const response = await api(cli, 'payments', input);
        const result = await response.json() as { replay?: boolean; payment?: { id: string }; error?: string };
        if (response.status === 202 || response.status === 200) {
          assert.equal(result.replay, response.status === 200);
          assert.equal(result.payment?.id, paymentKey(input.payment)); return;
        }
        assert.equal(response.status, 503, 'Only the fixed upstream-unavailable result can be retried');
        assert.ok(Object.keys(result).length === 1 &&
          result.error === 'Upstream RPC unavailable; check payment history before retrying',
        'Only the fixed redacted upstream-unavailable body may be retried');
        acceptance503Retries++; await new Promise(done => setTimeout(done, 100));
      }
      throw new Error('The unchanged signed intent did not become accepted within its test bound');
    }
    await accept(firstInput); await accept(secondInput);
    reader = new Projection(db);
    const firstId = paymentKey(firstInput.payment), secondId = paymentKey(secondInput.payment);
    const sends = () => relay.calls.filter(call => call.method === 'eth_sendRawTransaction');
    await until(() => {
      live(); return reader!.get(firstId)?.status === 'broadcast' && reader!.get(secondId)?.status === 'queued' &&
        sends().length > 0;
    }, 'The live CLI did not persist its unresolved reservation and queued successor');
    const reservation = reader.get(firstId)!, queued = reader.get(secondId)!;
    assert.ok(reservation.raw_tx && reservation.tx_hash);
    const raw = reservation.raw_tx, hash = reservation.tx_hash, nativeNonce = Transaction.from(raw).nonce;
    assert.equal(nativeNonce, initial.relayerNonce); assert.equal(keccak256(raw), hash);
    assert.equal(queued.raw_tx, null); assert.equal(queued.tx_hash, null);
    const freshSnapshot = () => {
      const fresh = new Projection(db);
      try { return fresh.transactionalSnapshot(); } finally { fresh.close(); }
    };
    const retained = freshSnapshot(), heldVersion = reader.dataVersion(), earlyDroppedAttempts = sends().length;
    assert.ok(sends().every(call => call.params?.[0] === raw), 'Only the first reserved bytes may be attempted');
    function held() {
      live(); assert.equal(reader!.get(firstId)?.status, 'broadcast');
      assert.equal(reader!.get(secondId)?.status, 'queued');
      assert.equal(reader!.journals().length, 0); assert.equal(reader!.events().length, 3);
      assert.ok(freshSnapshot() === retained, 'The private logical ledger changed during the held confirmation');
      assert.equal(reader!.dataVersion(), heldVersion, 'The live CLI committed during the refused confirmation');
    }
    held();

    let gate: ReturnType<typeof relay.pauseAfterForward> | undefined, armed!: () => void;
    const receiptArmed = new Promise<void>(done => { armed = done; });
    let forwardedSends = 0, forwardedReceipts = 0;
    relay.heal();
    relay.afterForward('eth_getTransactionReceipt', () => { forwardedReceipts++; });
    relay.afterForward('eth_sendRawTransaction', () => {
      forwardedSends++;
      if (!gate) { gate = relay.pauseAfterForward('eth_getTransactionReceipt'); armed(); }
    });
    await within(receiptArmed, 'Genuine send arming the receipt hold', 15000);
    await within(gate!.entered, 'Genuine post-broadcast receipt hold');
    // Future receipt failures keep the next tick unresolved after the stale
    // successful response is delivered; the already-held bytes are unaffected.
    relay.fail('eth_getTransactionReceipt', 'http-503');
    const receiptForwardBaseline = forwardedReceipts;
    held(); assert.equal(forwardedSends, 1); assert.equal(sends().length, earlyDroppedAttempts + 1);
    const oldReceipt = await local.provider.getTransactionReceipt(hash); assert.ok(oldReceipt?.status === 1);
    const oldBlock = await local.provider.getBlock(oldReceipt.blockNumber); assert.ok(oldBlock?.hash);
    assert.equal(oldBlock.hash, oldReceipt.blockHash); assert.equal(oldBlock.transactions[oldReceipt.index], hash);
    assert.equal(oldReceipt.blockNumber, beforeBlock.number + 1);
    await local.provider.send('evm_mine', []);
    const oldHead = await local.provider.getBlockNumber();
    assert.ok(oldHead >= oldReceipt.blockNumber + config.confirmations - 1);
    assert.equal(await local.token.balanceOf(local.payee.address), initial.payeeTokens + 125000000n);

    assert.equal(await local.provider.send('evm_revert', [chainSnapshot]), true);
    await local.provider.send('evm_increaseTime', [2]);
    for (let block = beforeBlock.number; block < oldHead; block++) await local.provider.send('evm_mine', []);
    const replacement = await local.provider.getBlock(oldReceipt.blockNumber); assert.ok(replacement?.hash);
    assert.notEqual(replacement.hash, oldReceipt.blockHash); assert.equal(replacement.transactions.length, 0);
    const replacementHead = await local.provider.getBlockNumber();
    assert.ok(replacementHead >= oldReceipt.blockNumber + config.confirmations - 1);
    const rollback = await Promise.all([
      local.provider.getTransactionReceipt(hash), local.provider.getTransaction(hash),
      local.token.balanceOf(local.payer.address), local.token.balanceOf(local.payee.address),
      local.router.nonces(local.payer.address), local.provider.getTransactionCount(local.relayer.address, 'pending'),
      local.provider.getBalance(local.relayer.address), local.provider.getTransactionCount(local.payer.address, 'pending')
    ]);
    assert.equal(rollback[0], null); assert.equal(rollback[1], null);
    assert.equal(rollback[2], initial.payerTokens); assert.equal(rollback[3], initial.payeeTokens);
    assert.equal(rollback[4], initial.paymentNonce); assert.equal(rollback[5], initial.relayerNonce);
    assert.equal(rollback[6], initial.relayerBalance); assert.equal(rollback[7], initial.payerNonce);
    held();

    let canonicalForwards = 0;
    relay.afterForward('eth_getBlockByNumber', () => { canonicalForwards++; });
    const checkpointOffset = relay.calls.length, sendCheckpoint = sends().length;
    const preflightCheckpoint = relay.calls.filter(call => call.method === 'eth_call').length;
    const nonceCheckpoint = relay.calls.filter(call => call.method === 'eth_getTransactionCount').length;
    gate!.release();
    let canonicalRequestIndex = -1, nextReceiptIndex = -1;
    await until(() => {
      held();
      const phase = relay.calls.slice(checkpointOffset);
      canonicalRequestIndex = phase.findIndex(call => call.method === 'eth_getBlockByNumber' &&
        call.params?.[0] === '0x' + oldReceipt.blockNumber.toString(16));
      nextReceiptIndex = phase.findIndex((call, index) => index > canonicalRequestIndex &&
        call.method === 'eth_getTransactionReceipt' && call.params?.[0] === hash);
      return canonicalRequestIndex >= 0 && canonicalForwards === 1 && nextReceiptIndex > canonicalRequestIndex;
    }, 'The live CLI did not consume fresh contradictory canonical evidence before its next blocked receipt request');
    // A later receipt request in this serialized worker is the completion
    // witness: a held block reply or unchanged state before delivery is weaker.
    assert.equal(canonicalForwards, 1); assert.equal(forwardedReceipts, receiptForwardBaseline);
    assert.equal(sends().length, sendCheckpoint);
    assert.equal(relay.calls.filter(call => call.method === 'eth_call').length, preflightCheckpoint);
    assert.equal(relay.calls.filter(call => call.method === 'eth_getTransactionCount').length, nonceCheckpoint);
    held();
    assert.equal((await local.provider.getBlock(oldReceipt.blockNumber))?.hash, replacement.hash);
    assert.equal(await local.provider.getTransactionReceipt(hash), null);

    relay.heal();
    relay.afterForward('eth_sendRawTransaction', () => { forwardedSends++; });
    await until(async () => {
      live(); return (await local.provider.getTransactionReceipt(hash))?.status === 1;
    }, 'The same reservation was not mined on the replacement branch');
    const recoveredReceipt = await local.provider.getTransactionReceipt(hash); assert.ok(recoveredReceipt?.status === 1);
    assert.notEqual(recoveredReceipt.blockHash, oldReceipt.blockHash);
    assert.ok(recoveredReceipt.blockNumber > replacementHead);
    await local.provider.send('evm_mine', []);
    await until(() => { live(); return reader!.get(firstId)?.status === 'settled'; },
      'The first reservation did not settle after replacement-branch confirmations');
    await until(() => { live(); return reader!.get(secondId)?.status === 'broadcast'; },
      'The queued successor did not acquire the next reservation');
    const successorReserved = reader.get(secondId)!; assert.ok(successorReserved.raw_tx && successorReserved.tx_hash);
    await until(async () => {
      live(); return (await local.provider.getTransactionReceipt(successorReserved.tx_hash!))?.status === 1;
    }, 'The successor did not mine on the replacement branch');
    await local.provider.send('evm_mine', []);
    await until(() => { live(); return reader!.get(secondId)?.status === 'settled'; },
      'The successor did not settle after replacement-branch confirmations');
    const recovered = reader.get(firstId)!, successor = reader.get(secondId)!;
    for (const field of ['payload', 'signature', 'fingerprint', 'raw_tx', 'tx_hash'] as const)
      assert.ok(recovered[field] === reservation[field], 'Recovery changed original private authorization/reservation evidence');
    assert.ok(successor.raw_tx && successor.tx_hash);
    assert.equal(keccak256(successor.raw_tx), successor.tx_hash);
    assert.equal(Transaction.from(successor.raw_tx).nonce, nativeNonce + 1);
    let finalFees = 0n;
    for (const row of [recovered, successor]) {
      const receipt: TransactionReceipt | null = await local.provider.getTransactionReceipt(row.tx_hash!);
      assert.ok(receipt?.status === 1); finalFees += receipt.fee;
      const canonical = await local.provider.getBlock(receipt.blockNumber); assert.ok(canonical);
      assert.equal(canonical.hash, receipt.blockHash); assert.equal(canonical.transactions[receipt.index], row.tx_hash);
      assert.equal(row.block_number, receipt.blockNumber); assert.equal(row.block_hash, receipt.blockHash);
      const journal: Record<string, SQLOutputValue> | undefined =
        reader.journals().find(entry => entry.payment_id === row.id); assert.ok(journal);
      assert.equal(journal.tx_hash, receipt.hash); assert.equal(journal.block_number, receipt.blockNumber);
      assert.equal(journal.block_hash, receipt.blockHash);
      for (const action of ['accepted', 'broadcast-prepared', 'settled'])
        assert.equal(reader.events().filter(event => event.payment_id === row.id && event.action === action).length, 1);
    }
    assert.equal(reader.journals().length, 2); assert.equal(reader.events().length, 6);
    assert.equal(await local.token.balanceOf(local.payer.address), initial.payerTokens - 132000000n);
    assert.equal(await local.token.balanceOf(local.payee.address), initial.payeeTokens + 132000000n);
    assert.equal(await local.router.nonces(local.payer.address), 2n);
    assert.equal(await local.provider.getTransactionCount(local.relayer.address, 'pending'), nativeNonce + 2);
    assert.equal(await local.provider.getBalance(local.relayer.address), initial.relayerBalance - finalFees);
    assert.equal(await local.provider.getTransactionCount(local.payer.address, 'pending'), initial.payerNonce);
    assert.equal(await local.provider.getBalance(local.payer.address), initial.payerBalance);
    assert.equal(forwardedSends, 3); assert.equal(sends().length, earlyDroppedAttempts + 3);
    assert.ok(sends().slice(earlyDroppedAttempts).every((call, index) =>
      call.params?.[0] === (index < 2 ? raw : successor.raw_tx)), 'Forwarded sends changed the expected reserved bytes');
    const settledProjection = freshSnapshot();
    for (const input of [firstInput, secondInput]) {
      const response = await api(cli, 'payments', input); assert.equal(response.status, 200);
      assert.equal((await response.json() as { replay: boolean }).replay, true);
    }
    const response = await api(cli, 'reconcile', {}); assert.equal(response.status, 200);
    const reconciliation = await response.json() as { checked: number; exceptions: string[] };
    assert.equal(reconciliation.checked, 2); assert.deepEqual(reconciliation.exceptions, []);
    assert.ok(freshSnapshot() === settledProjection, 'Replay/reconciliation changed the final private logical ledger');
    assert.equal(sends().length, earlyDroppedAttempts + 3);
    live();
    t.diagnostic(JSON.stringify({
      actualCliLifetimes: children.length, faultProcessKills: 0, confirmations: config.confirmations,
      originalReceiptBlock: oldReceipt.blockNumber, oldConfirmedHead: oldHead, replacementHead,
      canonicalHeightRepliesAfterStaleReceipt: canonicalForwards, nextBlockedReceiptAfterCanonicalReply: true,
      unresolvedProjectionRetained: true, queuedSuccessorRetained: true, staleReceiptConsumed: true,
      earlyDroppedSendAttempts: earlyDroppedAttempts, forwardedSendAttempts: forwardedSends,
      serviceSendAttempts: sends().length, sameHashMinedOnBothBranches: true,
      replacementBranchSettlements: 2, distinctFinalTransactions: 2, journalRows: 2,
      reconciliationChecked: reconciliation.checked, reconciliationExceptions: reconciliation.exceptions.length,
      acceptance503Retries
    }));
    completed = true;
  } finally {
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const cli of children) await cleanup(() => cli.kill());
    await cleanup(() => within(Promise.all(children.map(cli => cli.exited)), 'Every in-flight CLI close', 6000));
    await cleanup(() => reader?.close());
    await cleanup(() => proxy && within(proxy.close(), 'In-flight RPC proxy close', 8000));
    await cleanup(() => chain && within(chain.close(), 'In-flight chain close', 8000));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      const actual = realpathSync(directory!);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.equal(dirname(resolve(directory!)), workRoot);
      assert.ok(basename(actual).startsWith(prefix));
      assert.ok(children.every(cli => cli.child.exitCode !== null || cli.child.signalCode !== null));
      rmSync(actual, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'In-flight CLI reorganization cleanup failed');
  }
});

test('the actual RPC CLI retains a finalized settlement for review after a real reorganization and process crash', {
  timeout: 120000
}, async t => {
  compile();
  const children: CliHandle[] = [], requests = new Set<Promise<unknown>>();
  const workRoot = resolve('../../work'), prefix = 'cli-settled-review-';
  let directory: string | undefined, reader: Projection | undefined;
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let completed = false, cleaning = false;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  try {
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    const initialized = await within(startup, 'Settled-review development-chain startup', 45000);
    assert.ok(initialized, 'The development chain must start before cleanup');
    const local = initialized;
    const relay = proxy = await rpcProxy(local.provider._getConnection().url);
    mkdirSync(workRoot, { recursive: true }); directory = mkdtempSync(join(workRoot, prefix));
    const db = join(directory, 'journal.sqlite');
    const config = { db, rpc: relay.url, key: local.relayer.privateKey, router: String(local.router.target),
      onSpawn: (handle: CliHandle) => { children.push(handle); } };
    let cli = await startCli(config);
    reader = new Projection(db);
    const rpc = <T>(pending: Promise<T>) => within(track(pending), 'Settled-review direct chain request');
    const latest = await rpc(local.provider.getBlock('latest')); assert.ok(latest);
    const initialPayerTokens = await rpc(local.token.balanceOf(local.payer.address)) as bigint;
    const initialPayeeTokens = await rpc(local.token.balanceOf(local.payee.address)) as bigint;
    const signingDomain = domain(31337, config.router);
    async function signed(amount: string, nonce: string) {
      const payment: Payment = { paymentId: id(randomBytes(16).toString('hex')), payer: local.payer.address,
        payee: local.payee.address, token: String(local.token.target), amount, nonce,
        deadline: String(latest!.timestamp + 3600) };
      return { payment, signature: await local.payer.signTypedData(signingDomain, paymentTypes, payment) };
    }
    const controlInput = await signed('125000000', '0'), targetInput = await signed('7000000', '1');
    const controlId = paymentKey(controlInput.payment), targetId = paymentKey(targetInput.payment);
    const freshSnapshot = () => {
      const fresh = new Projection(db);
      try { return fresh.transactionalSnapshot(); } finally { fresh.close(); }
    };
    async function accept(input: typeof controlInput) {
      const response = await api(cli, 'payments', input); assert.equal(response.status, 202);
      const result = await response.json() as { replay: boolean; payment: { id: string } };
      assert.equal(result.replay, false); assert.equal(result.payment.id, paymentKey(input.payment));
    }
    const sends = () => relay.calls.filter(call => call.method === 'eth_sendRawTransaction');
    const nativeAccounts = [local.admin, local.relayer, local.payer];
    async function nativeState() {
      return Promise.all(nativeAccounts.map(async wallet => ({
        nonce: await rpc(local.provider.getTransactionCount(wallet.address, 'latest')),
        balance: await rpc(local.provider.getBalance(wallet.address))
      })));
    }
    await accept(controlInput);
    await until(() => reader!.get(controlId)?.status === 'settled', 'The unaffected control did not finalize');
    const control = reader.get(controlId)!; assert.ok(control.raw_tx && control.tx_hash);
    assert.equal(keccak256(control.raw_tx), control.tx_hash);
    const controlReceipt = await rpc(local.provider.getTransactionReceipt(control.tx_hash)); assert.ok(controlReceipt?.status === 1);
    const controlBlock = await rpc(local.provider.getBlock(controlReceipt.blockNumber)); assert.ok(controlBlock?.hash);
    assert.equal(controlBlock.hash, controlReceipt.blockHash); assert.equal(controlBlock.transactions[controlReceipt.index], control.tx_hash);
    const afterControl = {
      payerTokens: await rpc(local.token.balanceOf(local.payer.address)) as bigint,
      payeeTokens: await rpc(local.token.balanceOf(local.payee.address)) as bigint,
      paymentNonce: await rpc(local.router.nonces(local.payer.address)) as bigint,
      native: await nativeState()
    };
    assert.equal(afterControl.payerTokens, initialPayerTokens - 125000000n);
    assert.equal(afterControl.payeeTokens, initialPayeeTokens + 125000000n); assert.equal(afterControl.paymentNonce, 1n);
    const snapshot = await rpc(local.provider.send('evm_snapshot', []));
    await accept(targetInput);
    await until(() => reader!.get(targetId)?.status === 'settled', 'The later target did not finalize');
    const target = reader.get(targetId)!; assert.ok(target.raw_tx && target.tx_hash && target.block_hash);
    assert.equal(keccak256(target.raw_tx), target.tx_hash);
    assert.equal(Transaction.from(target.raw_tx).nonce, Transaction.from(control.raw_tx).nonce + 1);
    const targetReceipt = await rpc(local.provider.getTransactionReceipt(target.tx_hash)); assert.ok(targetReceipt?.status === 1);
    const targetBlock = await rpc(local.provider.getBlock(targetReceipt.blockNumber)); assert.ok(targetBlock?.hash);
    assert.equal(targetBlock.hash, targetReceipt.blockHash); assert.equal(targetBlock.transactions[targetReceipt.index], target.tx_hash);
    assert.ok(targetBlock.number > controlBlock.number);
    assert.equal(target.block_number, targetReceipt.blockNumber); assert.equal(target.block_hash, targetReceipt.blockHash);
    assert.equal(sends().length, 2);
    assert.ok(sends()[0].params?.[0] === control.raw_tx && sends()[1].params?.[0] === target.raw_tx);
    const journalsBefore = reader.journals(), auditBefore = reader.events();
    assert.equal(journalsBefore.length, 2); assert.equal(auditBefore.length, 6);
    for (const row of [control, target]) {
      const journal = journalsBefore.find(entry => entry.payment_id === row.id); assert.ok(journal);
      assert.equal(journal.tx_hash, row.tx_hash); assert.equal(journal.block_number, row.block_number); assert.equal(journal.block_hash, row.block_hash);
      for (const action of ['accepted', 'broadcast-prepared', 'settled'])
        assert.equal(auditBefore.filter(event => event.payment_id === row.id && event.action === action).length, 1);
    }
    assert.equal(await rpc(local.token.balanceOf(local.payee.address)), initialPayeeTokens + 132000000n);
    assert.equal(await rpc(local.router.nonces(local.payer.address)), 2n);
    const finalizedProjection = freshSnapshot();
    const cleanResponse = await api(cli, 'reconcile', {}); assert.equal(cleanResponse.status, 200);
    const clean = await cleanResponse.json() as { checked: number; exceptions: string[]; outstandingReviews: number };
    assert.equal(clean.checked, 2); assert.deepEqual(clean.exceptions, []); assert.equal(clean.outstandingReviews, 0);
    assert.equal(freshSnapshot(), finalizedProjection);

    // Only the fixture changes the chain. Both payments are already settled,
    // so the autonomous worker has no unresolved reservation to recover.
    assert.equal(await rpc(local.provider.send('evm_revert', [snapshot])), true);
    await rpc(local.provider.send('evm_increaseTime', [5]));
    for (let height = await rpc(local.provider.getBlockNumber()); height < targetReceipt.blockNumber; height++)
      await rpc(local.provider.send('evm_mine', []));
    const replacement = await rpc(local.provider.getBlock(targetReceipt.blockNumber)); assert.ok(replacement?.hash);
    assert.equal(replacement.transactions.length, 0); assert.notEqual(replacement.hash, targetReceipt.blockHash);
    assert.equal(await rpc(local.provider.getTransactionReceipt(target.tx_hash)), null);
    assert.equal(await rpc(local.provider.getTransaction(target.tx_hash)), null);
    assert.equal((await rpc(local.provider.getBlock(controlReceipt.blockNumber)))?.hash, controlReceipt.blockHash);
    async function replacementState() {
      assert.equal(await rpc(local.token.balanceOf(local.payer.address)), afterControl.payerTokens);
      assert.equal(await rpc(local.token.balanceOf(local.payee.address)), afterControl.payeeTokens);
      assert.equal(await rpc(local.router.nonces(local.payer.address)), afterControl.paymentNonce);
      assert.equal(await rpc(local.router.processed(local.payer.address, controlInput.payment.paymentId)), true);
      assert.equal(await rpc(local.router.processed(local.payer.address, targetInput.payment.paymentId)), false);
      assert.deepEqual(await nativeState(), afterControl.native);
      assert.equal(await rpc(local.provider.getTransactionReceipt(target.tx_hash!)), null);
      assert.equal(await rpc(local.provider.getTransaction(target.tx_hash!)), null);
      assert.equal(await rpc(local.provider.getBlockNumber()), targetReceipt!.blockNumber);
    }
    await replacementState(); assert.equal(freshSnapshot(), finalizedProjection);
    const reviewResponse = await api(cli, 'reconcile', {}); assert.equal(reviewResponse.status, 200);
    const reviewResult = await reviewResponse.json() as { checked: number; exceptions: string[]; outstandingReviews: number };
    assert.equal(reviewResult.checked, 2); assert.deepEqual(reviewResult.exceptions, [targetId]); assert.equal(reviewResult.outstandingReviews, 1);
    const reviewed = reader.get(targetId)!;
    const reviewError = 'Recorded settlement no longer matches canonical receipt and journal';
    assert.equal(reviewed.status, 'review'); assert.equal(reviewed.error, reviewError);
    for (const field of Object.keys(target) as (keyof RecordRow)[]) if (!['status', 'error', 'updated_at'].includes(field))
      assert.ok(reviewed[field] === target[field], 'Review changed retained authorization or inclusion evidence');
    assert.deepEqual(reader.get(controlId), control); assert.deepEqual(reader.journals(), journalsBefore);
    const auditReviewed = reader.events(); assert.equal(auditReviewed.length, 7);
    assert.deepEqual(auditReviewed.slice(0, 6), auditBefore);
    assert.equal(auditReviewed[6].payment_id, targetId); assert.equal(auditReviewed[6].action, 'review');
    assert.equal(auditReviewed[6].detail, reviewError);
    assert.equal(auditReviewed.filter(event => event.action === 'review').length, 1);
    const reviewProjection = freshSnapshot();
    const settleSelector = local.router.interface.getFunction('settle')!.selector.toLowerCase();
    const authSelector = local.router.interface.getFunction('isValidPaymentSignature')!.selector.toLowerCase();
    const callData = (call: typeof relay.calls[number]) => {
      const request = call.params?.[0] as { data?: string; input?: string } | undefined;
      return String(request?.data ?? request?.input ?? '').toLowerCase();
    };
    const dispatchCalls = (from: number) => relay.calls.slice(from).filter(call =>
      ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_estimateGas', 'eth_getTransactionCount'].includes(call.method) ||
      (call.method === 'eth_call' && callData(call).startsWith(settleSelector)));
    const afterReviewCalls = relay.calls.length;
    const targetReceiptCalls = () => relay.calls.filter(call => call.method === 'eth_getTransactionReceipt' &&
      String(call.params?.[0]).toLowerCase() === target.tx_hash!.toLowerCase()).length;
    const receiptBaseline = targetReceiptCalls();
    async function publicReview() {
      const response = await api(cli, 'payments/' + encodeURIComponent(targetId)); assert.equal(response.status, 200);
      const value = await response.json() as Record<string, unknown>;
      assert.deepEqual(Object.keys(value).sort(), ['id', 'status', 'tx_hash', 'block_number', 'block_hash', 'error',
        'created_at', 'updated_at', 'payment'].sort());
      assert.equal(value.id, targetId); assert.equal(value.status, 'review'); assert.equal(value.error, reviewError);
      assert.equal(value.tx_hash, target.tx_hash); assert.equal(value.block_number, target.block_number);
      assert.equal(value.block_hash, target.block_hash); assert.deepEqual(value.payment, JSON.parse(target.payload));
      return value;
    }
    const originalPublicReview = await publicReview();
    async function totals() {
      const response = await api(cli, 'totals'); assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { assets: [{ token: String(local.token.target).toLowerCase(),
        settledPayments: 1, settledBaseUnits: '125000000', reviewPayments: 1, reviewBaseUnits: '7000000' }] });
    }
    async function observeNoDispatch(label: string) {
      const version = reader!.dataVersion(), start = performance.now(); let observations = 0;
      await within((async () => {
        do {
          assert.equal(cli.child.exitCode, null); assert.equal(cli.child.signalCode, null);
          assert.equal(freshSnapshot(), reviewProjection); assert.equal(reader!.dataVersion(), version);
          assert.equal(dispatchCalls(afterReviewCalls).length, 0); assert.equal(targetReceiptCalls(), receiptBaseline);
          observations++; await new Promise(done => setTimeout(done, 125));
        } while (performance.now() - start < 2500);
      })(), label, 8000);
      const elapsedMs = performance.now() - start; assert.ok(elapsedMs >= 2500 && observations >= 3);
      const health = await fetch(cli.url + '/healthz', { signal: AbortSignal.timeout(5000) });
      assert.equal(health.status, 200); assert.equal((await health.json() as { status: string }).status, 'ok');
      await replacementState(); await totals(); assert.deepEqual(await publicReview(), originalPublicReview);
      assert.equal(freshSnapshot(), reviewProjection); assert.equal(dispatchCalls(afterReviewCalls).length, 0);
      return { elapsedMs: Math.floor(elapsedMs), observations };
    }
    const beforeCrash = await observeNoDispatch('Review observation before process crash');
    // This controlled fault occurs after the review transaction is durable,
    // not during SQLite COMMIT. The replacement writer is the normal entry point.
    const crashedPid = cli.child.pid;
    assert.ok(crashedPid, 'The fault must target the tracked live CLI process');
    assert.equal(cli.child.exitCode, null); assert.equal(cli.child.signalCode, null);
    assert.equal(cli.child.kill('SIGKILL'), true, 'The tracked live CLI must accept the explicit fault signal');
    const crashExit = await within(cli.exited, 'Reviewed CLI fault-process close', 6000);
    assert.ok(crashExit.signal === 'SIGKILL' || (crashExit.code !== null && crashExit.code !== 0));
    assert.equal(freshSnapshot(), reviewProjection, 'Crash changed the durable review before another writer opened');
    reader.close(); reader = new Projection(db);
    assert.equal(reader.transactionalSnapshot(), reviewProjection, 'Fresh reader must see the exact review before restart');
    cli = await startCli({ ...config, apiKey: cli.apiKey });
    assert.notEqual(cli.child.pid, crashedPid); assert.equal(children.length, 2);
    assert.equal(freshSnapshot(), reviewProjection);
    assert.deepEqual(await publicReview(), originalPublicReview);
    const replayStart = relay.calls.length;
    const replayResponse = await api(cli, 'payments', targetInput); assert.equal(replayResponse.status, 200);
    const replay = await replayResponse.json() as { replay: boolean; payment: Record<string, unknown> };
    assert.equal(replay.replay, true); assert.deepEqual(replay.payment, originalPublicReview);
    assert.ok(relay.calls.slice(replayStart).some(call => call.method === 'eth_call' && callData(call).startsWith(authSelector)),
      'Replay must perform the genuine authorization read while preserving the existing review');
    const repeatResponse = await api(cli, 'reconcile', {}); assert.equal(repeatResponse.status, 200);
    const repeat = await repeatResponse.json() as { checked: number; exceptions: string[]; outstandingReviews: number };
    assert.equal(repeat.checked, 1); assert.deepEqual(repeat.exceptions, []); assert.equal(repeat.outstandingReviews, 1);
    assert.equal(freshSnapshot(), reviewProjection); assert.equal(targetReceiptCalls(), receiptBaseline);
    const afterRestart = await observeNoDispatch('Review observation after restart, replay and reconciliation');
    assert.deepEqual(reader.get(controlId), control); assert.deepEqual(reader.get(targetId), reviewed);
    assert.deepEqual(reader.journals(), journalsBefore); assert.deepEqual(reader.events(), auditReviewed);
    assert.equal(sends().length, 2); assert.equal(dispatchCalls(afterReviewCalls).length, 0);
    t.diagnostic(JSON.stringify({
      actualCliLifetimes: children.length, faultProcessKills: 1, finalizedBeforeReorganization: 2,
      unchangedControlBlock: controlReceipt.blockNumber, orphanedTargetBlock: targetReceipt.blockNumber,
      replacementBlock: replacement.number, targetReceiptAndTransactionAbsent: true,
      initialReconciliationChecked: reviewResult.checked, newReviewExceptions: reviewResult.exceptions.length,
      repeatedReconciliationChecked: repeat.checked, repeatedNewReviewExceptions: repeat.exceptions.length,
      outstandingReviews: repeat.outstandingReviews, retainedJournalRows: journalsBefore.length,
      retainedAuditEvents: auditReviewed.length, reviewAuditEvents: 1, originalEvidenceRetained: true,
      exactProjectionBeforeRestart: true, replayReturnedReview: true, authorizationReadObserved: true,
      beforeCrashObservationMs: beforeCrash.elapsedMs, beforeCrashObservations: beforeCrash.observations,
      afterRestartObservationMs: afterRestart.elapsedMs, afterRestartObservations: afterRestart.observations,
      nominalWorkerIntervalMs: 1000, postReviewDispatchCalls: 0, serviceSendAttempts: sends().length,
      journalSettledBaseUnits: '125000000', journalReviewBaseUnits: '7000000', canonicalTransferBaseUnits: '125000000'
    }));
    completed = true;
  } finally {
    cleaning = true;
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => child.kill());
    await cleanup(() => within(Promise.all(children.map(child => child.exited)), 'Every settled-review CLI close', 6000));
    await cleanup(() => reader?.close());
    await cleanup(() => proxy && within(proxy.close(), 'Settled-review RPC proxy close', 8000));
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 'Settled-review startup cleanup', 8000));
    await cleanup(() => chain && within(chain.close(), 'Settled-review chain close', 8000));
    await cleanup(() => within(Promise.allSettled([...requests]), 'Settled-review direct request cleanup', 8000));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      const actual = realpathSync(directory!);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.equal(dirname(resolve(directory!)), workRoot);
      assert.ok(basename(actual).startsWith(prefix));
      assert.ok(children.every(child => child.child.exitCode !== null || child.child.signalCode !== null));
      rmSync(actual, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Settled-review CLI reorganization cleanup failed');
  }
});
