import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { makeServer } from '../src/http.ts';
import { type PaymentService } from '../src/service.ts';

// Native IPv4 loopback HTTP with a synthetic service: no RPC, database writes,
// EVM settlement, browser interaction, or external network is involved.
const apiKey = 'body-stream-fixture-' + 'a'.repeat(32);
const marker = 'PRIVATE_BODY_STREAM_SENTINEL';
const routes = ['/api/payments', '/api/demo/payment'] as const;
const oversized = Buffer.from(marker + 'π'.repeat(16385));
const fixed = { error: 'Request body exceeds 32 KiB' };
interface Reply {
  status: number | undefined; headers: IncomingHttpHeaders; bytes: Buffer;
  complete: boolean; requestEnded: boolean; serverClosed?: boolean; requestHeaders: IncomingHttpHeaders;
}
interface Context {
  send(path: string, chunks: Buffer[], options?: { end?: boolean; headers?: Record<string, string>;
    method?: 'GET' | 'POST'; waitForClose?: boolean }): Promise<Reply>;
  closeGracefully(): Promise<void>;
  calls: { accept: number; demo: number; rpc: number; store: number };
  received: unknown[];
}

async function within<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), 1500);
    })]);
  } finally { clearTimeout(timer); }
}

async function withHttp(run: (context: Context) => Promise<void>) {
  const calls = { accept: 0, demo: 0, rpc: 0, store: 0 }, received: unknown[] = [];
  const service = {
    accept: async (input: unknown) => { calls.accept++; received.push(input); return { replay: false, row: { id: 'stream-fixture' } }; },
    publicRow: (row: unknown) => row,
    provider: { getBlockNumber: async () => { calls.rpc++; return 17; } },
    store: new Proxy({}, { get: () => { calls.store++; throw new Error('Unexpected stream fixture store access'); } })
  } as unknown as PaymentService;
  const server = makeServer({ service, apiKey, port: 0, mode: 'demo', demoPayment: async amount => {
    calls.demo++; received.push(amount); return { payment: { id: 'stream-fixture' } };
  } });
  const clients: { req: import('node:http').ClientRequest; agent: Agent }[] = [];
  const observedHeaders: IncomingHttpHeaders[] = [];
  server.on('request', req => observedHeaders.push(req.headers));
  try {
    server.listen(0, '127.0.0.1');
    await within(once(server, 'listening'), 'Body stream HTTP readiness');
    const port = (server.address() as { port: number }).port;
    await run({ calls, received, closeGracefully: async () => {
      await within(server.drainRequests(), 'Body stream graceful drain');
      const closing = new Promise<void>((resolveClose, rejectClose) =>
        server.close(error => error ? rejectClose(error) : resolveClose()));
      server.closeIdleConnections();
      await within(closing, 'Body stream graceful close before client EOF');
    }, send: async (path, chunks, options = {}) => {
      const controller = new AbortController();
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const requestIndex = observedHeaders.length;
      const timer = setTimeout(() => controller.abort(new Error(path + ' response timed out after 1500ms')), 1500);
      const req = httpRequest({ hostname: '127.0.0.1', port, path, method: options.method ?? 'POST', agent,
        signal: controller.signal, headers: { Connection: 'keep-alive', Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json', ...options.headers } });
      clients.push({ req, agent });
      const closed = new Promise<void>(resolveClose => req.once('socket', socket => socket.once('close', () => resolveClose())));
      const response = new Promise<Reply>((resolveReply, reject) => {
        req.once('error', error => reject(controller.signal.aborted ? controller.signal.reason : error));
        req.once('response', res => {
          const bytes: Buffer[] = [];
          res.on('data', chunk => bytes.push(Buffer.from(chunk)));
          res.once('error', reject);
          res.once('aborted', () => reject(new Error(path + ' response aborted')));
          res.once('end', () => resolveReply({ status: res.statusCode, headers: res.headers,
            bytes: Buffer.concat(bytes), complete: res.complete, requestEnded: req.writableEnded,
            requestHeaders: observedHeaders[requestIndex] ?? {} }));
        });
      });
      void response.catch(() => {});
      try {
        req.flushHeaders();
        for (const chunk of chunks) {
          req.write(chunk);
          await new Promise<void>(resolveTick => setImmediate(resolveTick));
        }
        if (options.end !== false) req.end();
        const reply = await response;
        clearTimeout(timer);
        if (options.end === false && options.waitForClose !== false)
          reply.serverClosed = await within(closed, path + ' server socket close').then(() => true, () => false);
        return reply;
      } finally {
        clearTimeout(timer);
      }
    } });
  } finally {
    for (const { req, agent } of clients) { req.destroy(); agent.destroy(); }
    try { await within(server.drainRequests(), 'Body stream HTTP drain'); }
    finally {
      server.closeAllConnections();
      if (server.listening) await within(new Promise<void>((resolveClose, rejectClose) =>
        server.close(error => error ? rejectClose(error) : resolveClose())), 'Body stream HTTP close');
    }
  }
}

function assertJson(reply: Reply, status: number, body: unknown) {
  assert.equal(reply.status, status);
  assert.equal(reply.complete, true);
  assert.equal(reply.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(reply.bytes.toString('utf8')), body);
}
function assertUntouched(context: Context) {
  assert.deepEqual(context.calls, { accept: 0, demo: 0, rpc: 0, store: 0 });
  assert.deepEqual(context.received, []);
}
async function assertHealthy(context: Context) {
  const reply = await context.send('/api/bootstrap', [], { method: 'GET' });
  assertJson(reply, 200, { apiKey });
}

const framings: { name: string; chunks: Buffer[]; headers: Record<string, string> }[] = [
    { name: 'chunked', chunks: [oversized], headers: {} },
    { name: 'staged chunked', chunks: [Buffer.alloc(16384, 32), Buffer.alloc(16384, 32), Buffer.from(marker)], headers: {} },
    { name: 'incomplete Content-Length', chunks: [oversized], headers: { 'Content-Length': '131072' } }
];
const guards: { name: string; headers: Record<string, string>; status: number; error: string }[] = [
  { name: 'authentication', headers: { Authorization: 'Bearer incorrect-token' }, status: 401, error: 'Bearer token required' },
  { name: 'origin', headers: { Origin: 'http://body-stream.invalid' }, status: 403, error: 'Cross-origin request rejected' }
];
for (const route of routes) {
  for (const framing of framings) test('partial ' + framing.name + ' oversize replies and closes before client EOF on ' + route, { timeout: 6000 }, async t => {
    await withHttp(async context => {
      assert.ok(framing.chunks.reduce((sum, chunk) => sum + chunk.length, 0) > 32768);
      const reply = await context.send(route, framing.chunks, { end: false, headers: framing.headers });
      t.diagnostic(JSON.stringify({ status: reply.status, responseComplete: reply.complete,
        clientEnded: reply.requestEnded, connection: reply.headers.connection, socketClosed: reply.serverClosed }));
      assertJson(reply, 422, fixed);
      assert.equal(reply.requestHeaders.connection, 'keep-alive');
      assert.equal(reply.requestHeaders['content-length'], framing.headers['Content-Length']);
      assert.equal(reply.requestHeaders['transfer-encoding'], framing.headers['Content-Length'] ? undefined : 'chunked');
      assert.equal(reply.requestEnded, false, 'The server must reply before the client ends its oversized body');
      assert.equal(reply.headers.connection, 'close');
      assert.equal(reply.serverClosed, true, 'The server must close without client EOF or client-side destruction');
      assert.ok(!reply.bytes.includes(Buffer.from(marker)));
      assertUntouched(context);
      await assertHealthy(context);
      assertUntouched(context);
    });
  });

  test('a streamed exact 32 KiB UTF-8 JSON body reaches its handler on ' + route, { timeout: 6000 }, async () => {
    await withHttp(async context => {
      const input = { amount: '1.25', sentinel: 'π🙂' }, payload = Buffer.from(JSON.stringify(input));
      const boundary = Buffer.concat([Buffer.alloc(32768 - payload.length, 32), payload]);
      assert.equal(boundary.length, 32768);
      const reply = await context.send(route, [boundary.subarray(0, 1024), boundary.subarray(1024, 32000), boundary.subarray(32000)]);
      assertJson(reply, 202, route === '/api/payments'
        ? { replay: false, payment: { id: 'stream-fixture' } } : { payment: { id: 'stream-fixture' } });
      assert.equal(reply.headers.connection, 'keep-alive');
      assert.deepEqual(context.calls, { accept: route === '/api/payments' ? 1 : 0,
        demo: route === '/api/demo/payment' ? 1 : 0, rpc: 0, store: 0 });
      assert.deepEqual(context.received, route === '/api/payments' ? [input] : ['1.25']);
    });
  });

  test('streamed malformed JSON keeps its fixed 400 on ' + route, { timeout: 6000 }, async () => {
    await withHttp(async context => {
      const reply = await context.send(route, ['{"amount":', '"' + marker + '"', ',}'].map(chunk => Buffer.from(chunk)));
      assertJson(reply, 400, { error: 'Invalid JSON request body' });
      assert.equal(reply.headers.connection, 'keep-alive');
      assertUntouched(context);
      await assertHealthy(context);
      assertUntouched(context);
    });
  });

  for (const guard of guards) test(guard.name + ' precedes parsing a completed oversized stream on ' + route, { timeout: 6000 }, async () => {
    await withHttp(async context => {
      const reply = await context.send(route, [oversized], { headers: guard.headers });
      assertJson(reply, guard.status, { error: guard.error });
      assertUntouched(context);
      await assertHealthy(context);
      assertUntouched(context);
    });
  });
}

test('an unfinished oversized request permits graceful listener close without ending or destroying its client', { timeout: 6000 }, async () => {
  await withHttp(async context => {
    const reply = await context.send('/api/payments', [oversized], { end: false, waitForClose: false });
    assertJson(reply, 422, fixed);
    assert.equal(reply.requestEnded, false);
    await context.closeGracefully();
    assertUntouched(context);
  });
});
