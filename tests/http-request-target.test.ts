import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, get, type IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import { makeServer } from '../src/http.ts';
import type { PaymentService } from '../src/service.ts';

// Real HTTP requests with synthetic service counters; no payment/EVM execution.
const apiKey = 'request-target-fixture-' + 'a'.repeat(32);
const privateMarker = 'REQUEST_TARGET_PRIVATE_CANARY';
const fixed = { error: 'Invalid request target' };
const securityHeaders = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
};
interface Response { status: number | undefined; headers: IncomingHttpHeaders; text: string; socket: Socket | undefined }
type Counters = { dispatched: number; rpc: number; store: number; accept: number; reconcile: number; demo: number; publicRow: number };

async function within<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

async function withHttp(run: (context: {
  request(target: string, headers?: Record<string, string>): Promise<Response>;
  calls: Counters; drain(): Promise<void>;
}) => Promise<void>) {
  const calls: Counters = { dispatched: 0, rpc: 0, store: 0, accept: 0, reconcile: 0, demo: 0, publicRow: 0 };
  const unexpected = (name: Exclude<keyof Counters, 'dispatched'>): never => {
    calls[name]++; throw new Error('Unexpected request-target service operation');
  };
  const service = {
    provider: { getBlockNumber: async () => { calls.rpc++; return 17; }, getBlock: async () => unexpected('rpc') },
    store: new Proxy({ assetTotals: () => { calls.store++; return []; } }, {
      get(target, name) { return name === 'assetTotals' ? target.assetTotals : unexpected('store'); }
    }),
    accept: async () => unexpected('accept'), reconcile: async () => unexpected('reconcile'),
    publicRow: () => unexpected('publicRow')
  } as unknown as PaymentService;
  const server = makeServer({ service, apiKey, port: 0, mode: 'rpc', demoPayment: async () => unexpected('demo') });
  server.on('request', () => { calls.dispatched++; });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const requests = new Set<Promise<unknown>>();
  server.listen(0, '127.0.0.1');
  try {
    await within(once(server, 'listening'), 'Request-target listener readiness');
    const port = (server.address() as { port: number }).port;
    function request(target: string, headers: Record<string, string> = {}) {
      const pending = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Request-target response exceeded its test bound')), 1500);
        let socket: Socket | undefined, response: import('node:http').IncomingMessage | undefined, completed = false;
        const req = get({ hostname: '127.0.0.1', port, path: target, agent, signal: controller.signal,
          headers: { Host: '127.0.0.1:' + port, Authorization: 'Bearer ' + apiKey, ...headers } });
        req.once('socket', value => { socket = value; });
        try {
          return await new Promise<Response>((resolveResponse, reject) => {
            req.once('error', reject);
            req.once('response', res => {
              response = res; const chunks: Buffer[] = [];
              res.on('data', chunk => chunks.push(Buffer.from(chunk)));
              res.once('error', reject);
              res.once('aborted', () => reject(new Error('Request-target response aborted')));
              res.once('end', () => {
                completed = true;
                resolveResponse({ status: res.statusCode, headers: res.headers,
                  text: Buffer.concat(chunks).toString('utf8'), socket });
              });
            });
          });
        } finally {
          clearTimeout(timer);
          if (!completed) { controller.abort(); response?.destroy(); req.destroy(); }
        }
      })();
      requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {});
      return pending;
    }
    await run({ request, calls, drain: () => within(server.drainRequests(), 'Request-target explicit drain') });
  } finally {
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    await cleanup(() => within(server.drainRequests(), 'Request-target cleanup drain'));
    await cleanup(() => agent.destroy());
    await cleanup(() => server.closeAllConnections());
    if (server.listening) await cleanup(() => within(new Promise<void>((resolveClose, rejectClose) =>
      server.close(error => error ? rejectClose(error) : resolveClose())), 'Request-target listener close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 'Request-target client cleanup'));
    if (failures.length) throw new AggregateError(failures, 'Request-target fixture cleanup failed');
  }
}

function assertJson(response: Response, status: number, body: unknown) {
  assert.equal(response.status, status);
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  for (const [name, value] of Object.entries(securityHeaders)) assert.equal(response.headers[name], value, name);
  assert.deepEqual(JSON.parse(response.text), body);
  assert.ok(!response.text.includes(apiKey) && !response.text.includes(privateMarker), 'Responses must omit private fixture input');
}
function assertNoOperations(calls: Counters, dispatched: number) {
  assert.deepEqual(calls, { dispatched, rpc: 0, store: 0, accept: 0, reconcile: 0, demo: 0, publicRow: 0 });
}

for (const input of [
  { name: 'unterminated IPv6 authority', target: 'http://[::1' },
  { name: 'out-of-range authority port', target: 'http://127.0.0.1:65536/' },
  { name: 'nonnumeric authority port', target: 'http://host:bad/' },
  { name: 'invalid escaped authority', target: 'http://%zz.invalid/' },
  { name: 'private query on a malformed authority', target: 'http://host:70000/api/payments?token=' + privateMarker }
]) {
  test('malformed request target ' + input.name + ' receives a fixed 400 before service operations', { timeout: 7000 }, async () => {
    await withHttp(async ({ request, calls }) => {
      const response = await request(input.target);
      assertJson(response, 400, fixed);
      assert.ok(!response.text.includes(input.target), 'The rejected target must not be reflected');
      assertNoOperations(calls, 1); // Native parser dispatched this request to the application.
    });
  });
}

test('a malformed target permits keep-alive followup with ordinary and valid absolute targets', { timeout: 7000 }, async () => {
  await withHttp(async ({ request, calls }) => {
    const rejected = await request('http://host:bad/');
    assertJson(rejected, 400, fixed); assertNoOperations(calls, 1);
    const ordinary = await request('/healthz');
    assertJson(ordinary, 200, { status: 'ok', mode: 'rpc' });
    assert.ok(rejected.socket && ordinary.socket === rejected.socket, 'A completed malformed response must retain keep-alive usability');
    const absolute = await request('http://example.invalid/healthz?ignored=1');
    assertJson(absolute, 200, { status: 'ok', mode: 'rpc' });
    const totals = await request('/api/totals');
    assertJson(totals, 200, { assets: [] });
    assert.deepEqual(calls, { dispatched: 4, rpc: 2, store: 1, accept: 0, reconcile: 0, demo: 0, publicRow: 0 });
  });
});

test('host and origin guards precede malformed target parsing while valid API authentication stays required', { timeout: 7000 }, async () => {
  await withHttp(async ({ request, calls }) => {
    assertJson(await request('http://host:bad/', { Host: 'foreign.invalid' }), 403, { error: 'Unrecognized host' });
    assertJson(await request('http://host:bad/', { Origin: 'http://foreign.invalid' }), 403, { error: 'Cross-origin request rejected' });
    assertJson(await request('/api/totals', { Authorization: 'Bearer incorrect' }), 401, { error: 'Bearer token required' });
    assertNoOperations(calls, 3);
  });
});

test('draining retains its fixed 503 before malformed target and origin guards', { timeout: 7000 }, async () => {
  await withHttp(async ({ request, calls, drain }) => {
    await drain();
    const response = await request('http://host:bad/', { Host: 'foreign.invalid', Origin: 'http://foreign.invalid' });
    // The pre-existing drain response runs outside the ordinary handler headers.
    assert.equal(response.status, 503);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(response.text), { error: 'Service is shutting down' });
    assert.equal(response.headers.connection, 'close');
    assertNoOperations(calls, 1);
  });
});

test('URL-parseable malformed path escapes retain their existing static and payment lookup errors', { timeout: 7000 }, async () => {
  await withHttp(async ({ request, calls }) => {
    assertJson(await request('/%'), 422, { error: 'URI malformed' });
    assertJson(await request('/api/payments/%ZZ'), 400, { error: 'Invalid payment identifier' });
    assertNoOperations(calls, 2);
  });
});
