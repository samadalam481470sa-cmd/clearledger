import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { keccak256, parseUnits } from 'ethers';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { createMinedReceiptGateProxy } from './fixtures/mined-receipt-gate.ts';

const TARGET = '0x' + '11'.repeat(32), OTHER = '0x' + '22'.repeat(32);
const rpc = (method: string, params: unknown[], id: number | string) => ({ jsonrpc: '2.0', id, method, params });
const receiptCall = (txHash: string, id: number | string) => rpc('eth_getTransactionReceipt', [txHash], id);
const receiptReply = (txHash: string, id: number | string, status = '0x1') =>
  ({ jsonrpc: '2.0', id, result: { transactionHash: txHash, status, blockNumber: '0x7', blockHash: '0x' + '33'.repeat(32) } });

async function within<T>(pending: Promise<T>, message: string, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
async function until(check: () => boolean, message: string) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
  }
  assert.fail(message);
}

// Raw HTTP clients preserve response bytes, including malformed JSON. Every
// request and body reader is tracked and explicitly aborted/drained on cleanup.
function clients() {
  const active = new Set<Promise<unknown>>(), pending = new Set<ReturnType<typeof request>>();
  function start(url: string, value: unknown) {
    const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    let call!: ReturnType<typeof request>, response: IncomingMessage | undefined;
    const promise = new Promise<{ status: number; bytes: Buffer }>((resolveReply, reject) => {
      let settled = false;
      const fail = () => { if (!settled) { settled = true; reject(new Error('Test RPC client stopped')); } };
      call = request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, incoming => {
        response = incoming;
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        incoming.once('end', () => { if (!settled) { settled = true; resolveReply({ status: incoming.statusCode!, bytes: Buffer.concat(chunks) }); } });
        incoming.once('error', fail); incoming.once('aborted', fail);
        incoming.once('close', () => { if (!incoming.complete) fail(); });
      });
      call.once('error', fail);
      const timeout = setTimeout(() => { call.destroy(); response?.destroy(); fail(); }, 15000);
      call.once('close', () => { clearTimeout(timeout); pending.delete(call); });
      pending.add(call); call.end(body);
    });
    active.add(promise); void promise.finally(() => active.delete(promise)).catch(() => {});
    return { promise, abort() { call.destroy(new Error('Test RPC client stopped')); response?.destroy(); } };
  }
  return { start, async send(url: string, value: unknown) { return start(url, value).promise; },
    async close() { for (const call of pending) call.destroy(); await within(Promise.allSettled([...active]), 'Test HTTP clients did not drain'); },
    count: () => active.size };
}
async function fakeUpstream(reply: (req: IncomingMessage, res: ServerResponse, bytes: Buffer) => void) {
  const handlers = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const active = (async () => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        reply(req, res, Buffer.concat(chunks));
      } catch { res.destroy(); }
    })();
    handlers.add(active); void active.finally(() => handlers.delete(active)).catch(() => {});
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    async close() { server.closeAllConnections(); await within(new Promise<void>(resolveClose => server.close(() => resolveClose())), 'Fake upstream did not close');
      await within(Promise.allSettled([...handlers]), 'Fake upstream handlers did not drain'); } };
}

test('a known native mined receipt remains withheld across retries and client abort until release', { timeout: 45000 }, async t => {
  const client = clients();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let proxy: Awaited<ReturnType<typeof createMinedReceiptGateProxy>> | undefined;
  try {
    compile(); chain = await localChain();
    const upstream = chain.provider._getConnection().url;
    proxy = await createMinedReceiptGateProxy(upstream);
    const nonce = await chain.provider.getTransactionCount(chain.relayer.address, 'latest');
    const raw = await chain.relayer.signTransaction({ chainId: 31337, type: 2, nonce, to: chain.payee.address,
      value: 1n, gasLimit: 21000n, maxFeePerGas: parseUnits('2', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei') });
    const target = keccak256(raw), gate = proxy.hold(target);
    const initialCall = receiptCall(target, 1);
    const initial = await client.send(proxy.url, initialCall);
    assert.equal(initial.status, 200); assert.equal(JSON.parse(initial.bytes.toString()).result, null);
    assert.deepEqual(initial, await client.send(upstream, initialCall));
    const otherHash = chain.token.deploymentTransaction()!.hash, otherCall = receiptCall(otherHash, 'unrelated');
    const unrelated = await client.send(proxy.url, otherCall);
    assert.equal(JSON.parse(unrelated.bytes.toString()).result.status, '0x1');
    assert.deepEqual(unrelated, await client.send(upstream, otherCall));
    assert.deepEqual(gate.stats(), { matched: 0, live: 0, delivered: 0, released: false });
    assert.equal(await chain.provider.send('eth_sendRawTransaction', [raw]), target);
    const genuine = await chain.provider.getTransactionReceipt(target); assert.ok(genuine?.status === 1);
    let completed = 0;
    const first = client.start(proxy.url, receiptCall(target, 2));
    void first.promise.then(() => completed++, () => completed++);
    await within(gate.entered, 'Genuine matching receipt was not withheld');
    const second = client.start(proxy.url, receiptCall(target, 3));
    void second.promise.then(() => completed++, () => completed++);
    await until(() => gate.stats().matched === 2 && gate.stats().live === 2, 'Matching retry bypassed the receipt barrier');
    assert.equal(completed, 0); assert.equal(gate.stats().delivered, 0);
    first.abort(); await assert.rejects(first.promise, { message: 'Test RPC client stopped' });
    await until(() => gate.stats().live === 1, 'Aborted client remained counted as live');
    const retry = client.start(proxy.url, receiptCall(target, 4));
    void retry.promise.then(() => completed++, () => completed++);
    await until(() => gate.stats().matched === 3 && gate.stats().live === 2, 'A post-abort retry bypassed the receipt barrier');
    assert.equal(completed, 1); assert.equal(gate.stats().delivered, 0); assert.equal(gate.stats().released, false);
    await chain.provider.send('evm_mine', []);
    const blockCall = rpc('eth_blockNumber', [], 5), block = await client.send(proxy.url, blockCall);
    assert.deepEqual(block, await client.send(upstream, blockCall));
    assert.ok(Number(BigInt(JSON.parse(block.bytes.toString()).result)) >= genuine.blockNumber + 1);
    const expectedSecond = await client.send(upstream, receiptCall(target, 3));
    const expectedRetry = await client.send(upstream, receiptCall(target, 4));
    gate.release(); gate.release();
    assert.deepEqual(await within(second.promise, 'Released receipt did not reach its client'), expectedSecond);
    assert.deepEqual(await within(retry.promise, 'Released retry did not reach its client'), expectedRetry);
    await until(() => gate.stats().live === 0 && gate.stats().delivered === 2, 'Released receipt accounting did not drain');
    const laterCall = receiptCall(target, 6);
    assert.deepEqual(await client.send(proxy.url, laterCall), await client.send(upstream, laterCall));
    assert.deepEqual(gate.stats(), { matched: 3, live: 0, delivered: 2, released: true });

    const closingGate = proxy.hold(target), unusedGate = proxy.hold(OTHER);
    const closingClient = client.start(proxy.url, receiptCall(target, 7));
    await within(closingGate.entered, 'Close control did not reach its active gate');
    assert.equal(closingGate.stats().live, 1);
    await within(proxy.close(), 'Closing the receipt proxy did not drain');
    await assert.rejects(closingClient.promise, { message: 'Test RPC client stopped' });
    assert.deepEqual(closingGate.stats(), { matched: 1, live: 0, delivered: 0, released: true });
    assert.deepEqual(unusedGate.stats(), { matched: 0, live: 0, delivered: 0, released: true });
    assert.throws(() => proxy!.hold(target), { message: 'Receipt gate proxy is closing' });
    assert.equal(client.count(), 0);
    t.diagnostic(JSON.stringify({ native: true, initialNullPassed: true, unrelatedMinedReceiptPassed: true,
      matchedBeforeRelease: 3, abortedHeldClients: 1, deliveredAfterRelease: 2, canonicalDepthAtLeast: 2,
      separateBlockQueryPassed: true, closeSuppressedHeldDelivery: true, unusedGateReleased: true, clientsDrained: true }));
  } finally {
    const failures: unknown[] = [];
    for (const close of [() => proxy?.close(), () => client.close(), () => chain ? within(chain.close(), 'Native chain cleanup did not finish') : undefined]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Native receipt gate cleanup failed');
  }
});

test('receipt gate forwards nonmatching, malformed and failed wire evidence without consuming the barrier', { timeout: 15000 }, async () => {
  const client = clients();
  let status = 200, responseBytes = Buffer.from('null');
  const upstream = await fakeUpstream((_req, res) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(responseBytes); });
  const proxy = await createMinedReceiptGateProxy(upstream.url), gate = proxy.hold(TARGET);
  try {
    const cases = [
      { name: 'HTTP failure', status: 503, request: receiptCall(TARGET, 1), reply: receiptReply(TARGET, 1) },
      { name: 'JSON-RPC error', request: receiptCall(TARGET, 1), reply: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Controlled RPC error' } } },
      { name: 'null receipt', request: receiptCall(TARGET, 1), reply: { jsonrpc: '2.0', id: 1, result: null } },
      { name: 'reverted receipt', request: receiptCall(TARGET, 1), reply: receiptReply(TARGET, 1, '0x0') },
      { name: 'different result hash', request: receiptCall(TARGET, 1), reply: receiptReply(OTHER, 1) },
      { name: 'uncorrelated response ID', request: receiptCall(TARGET, 1), reply: receiptReply(TARGET, 2) },
      { name: 'different requested hash', request: receiptCall(OTHER, 1), reply: receiptReply(OTHER, 1) },
      { name: 'different method', request: rpc('eth_blockNumber', [], 1), reply: receiptReply(TARGET, 1) },
      { name: 'malformed response', request: receiptCall(TARGET, 1), bytes: Buffer.from([0x7b, 0x00, 0xff]) },
      { name: 'malformed request', request: Buffer.from('{malformed request'), reply: receiptReply(TARGET, 1) }
    ];
    for (const control of cases) {
      status = control.status ?? 200; responseBytes = control.bytes ?? Buffer.from(JSON.stringify(control.reply));
      const actual = await client.send(proxy.url, control.request);
      assert.equal(actual.status, status, control.name); assert.deepEqual(actual.bytes, responseBytes, control.name);
      assert.deepEqual(gate.stats(), { matched: 0, live: 0, delivered: 0, released: false }, control.name);
    }
    assert.throws(() => proxy.hold('invalid hash'), { message: 'Receipt gate requires a transaction hash' });
    assert.throws(() => proxy.hold(TARGET), { message: 'Receipt gate is already armed for this transaction' });
  } finally { await proxy.close(); await client.close(); await upstream.close(); }
});

test('receipt gate correlates shuffled batches and closes a partially read upstream body without delivery', { timeout: 15000 }, async () => {
  const client = clients();
  let responseBytes = Buffer.from('null'), partialBody = false, partialEntered!: () => void;
  const partial = new Promise<void>(resolvePartial => { partialEntered = resolvePartial; });
  const upstream = await fakeUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (partialBody) { res.write('{"jsonrpc":"2.0","result":'); partialEntered(); }
    else res.end(responseBytes);
  });
  const proxy = await createMinedReceiptGateProxy(upstream.url), gate = proxy.hold(TARGET);
  try {
    const batch = [rpc('eth_blockNumber', [], 10), receiptCall(TARGET, 'target')];
    for (const ambiguous of [
      { request: batch, response: [receiptReply(TARGET, 10), { jsonrpc: '2.0', id: 'target', result: null }] },
      { request: [receiptCall(TARGET, 'same'), rpc('eth_blockNumber', [], 'same')], response: [receiptReply(TARGET, 'same')] },
      { request: batch, response: [receiptReply(TARGET, 'target'), receiptReply(TARGET, 'target')] }
    ]) {
      responseBytes = Buffer.from(JSON.stringify(ambiguous.response));
      assert.deepEqual((await client.send(proxy.url, ambiguous.request)).bytes, responseBytes);
      assert.equal(gate.stats().matched, 0);
    }
    responseBytes = Buffer.from(JSON.stringify([receiptReply(TARGET, 'target'), { jsonrpc: '2.0', id: 10, result: '0x8' }]));
    const held = client.start(proxy.url, batch);
    await within(gate.entered, 'Shuffled matching receipt was not correlated');
    assert.deepEqual(gate.stats(), { matched: 1, live: 1, delivered: 0, released: false });
    gate.release(); assert.deepEqual((await held.promise).bytes, responseBytes);
    await until(() => gate.stats().delivered === 1, 'Batch delivery was not counted');
    partialBody = true;
    const stalled = client.start(proxy.url, receiptCall(TARGET, 99));
    await within(partial, 'Upstream partial body did not begin');
    const started = performance.now(); await within(proxy.close(), 'Partial-body close did not drain');
    assert.ok(performance.now() - started < 5000);
    await assert.rejects(stalled.promise, { message: 'Test RPC client stopped' });
    assert.equal(gate.stats().delivered, 1);
    assert.equal(client.count(), 0);
  } finally { await proxy.close(); await client.close(); await upstream.close(); }
});

test('receipt gate close aborts an upstream exchange before response headers arrive', { timeout: 10000 }, async () => {
  const client = clients();
  let entered!: () => void;
  const waiting = new Promise<void>(resolveEntered => { entered = resolveEntered; });
  const upstream = await fakeUpstream(() => { entered(); });
  const proxy = await createMinedReceiptGateProxy(upstream.url), gate = proxy.hold(TARGET);
  try {
    const pending = client.start(proxy.url, receiptCall(TARGET, 1));
    await within(waiting, 'Upstream did not receive the pending request');
    await within(proxy.close(), 'Pre-header upstream close did not drain');
    await assert.rejects(pending.promise, { message: 'Test RPC client stopped' });
    assert.deepEqual(gate.stats(), { matched: 0, live: 0, delivered: 0, released: true });
    assert.equal(client.count(), 0);
  } finally { await proxy.close(); await client.close(); await upstream.close(); }
});
