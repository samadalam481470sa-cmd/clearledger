import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, get, type IncomingHttpHeaders } from 'node:http';
import { test, type TestContext } from 'node:test';
import { makeServer } from '../src/http.ts';
import type { PaymentService } from '../src/service.ts';

// Native HTTP with synthetic read-only service counters and test-local clocks.
// The operating-system clock, payment storage and an EVM are never changed.
const apiKey = 'quota-clock-fixture-' + 'a'.repeat(32);
const limited = { error: 'Rate limit exceeded' };
interface Response { status: number | undefined; headers: IncomingHttpHeaders; text: string }
interface Clock { wall: number; elapsed: number }
interface Calls { totals: number; health: number; unexpected: number }

async function within<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

async function withHttp(t: TestContext, run: (context: {
  request(path?: string, headers?: Record<string, string>): Promise<Response>;
  calls: Calls; clock: Clock;
}) => Promise<void>) {
  const clock = { wall: 1_800_000_000_000, elapsed: 1000 };
  const calls = { totals: 0, health: 0, unexpected: 0 };
  const unexpected = (): never => { calls.unexpected++; throw new Error('Unexpected quota service operation'); };
  const service = {
    provider: { getBlockNumber: async () => { calls.health++; return 17; } },
    store: { assetTotals: () => { calls.totals++; return []; } },
    accept: unexpected, reconcile: unexpected, publicRow: unexpected
  } as unknown as PaymentService;
  const server = makeServer({ service, apiKey, port: 0, mode: 'rpc' });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const pending = new Set<Promise<Response>>();
  try {
    t.mock.method(Date, 'now', () => clock.wall);
    t.mock.method(performance, 'now', () => clock.elapsed);
    const ready = once(server, 'listening'); server.listen(0, '127.0.0.1');
    await within(ready, 'Quota-clock listener readiness');
    const port = (server.address() as { port: number }).port;
    function request(path = '/api/totals', headers: Record<string, string> = {}) {
      const operation = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Quota-clock response exceeded its test bound')), 1500);
        let response: import('node:http').IncomingMessage | undefined, completed = false;
        const req = get({ hostname: '127.0.0.1', port, path, agent, signal: controller.signal,
          headers: { Host: '127.0.0.1:' + port, Authorization: 'Bearer ' + apiKey, ...headers } });
        try {
          return await new Promise<Response>((resolve, reject) => {
            req.once('error', reject);
            req.once('response', res => {
              response = res; const chunks: Buffer[] = [];
              res.on('data', chunk => chunks.push(Buffer.from(chunk)));
              res.once('error', reject);
              res.once('aborted', () => reject(new Error('Quota-clock response aborted')));
              res.once('end', () => {
                completed = true;
                resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
              });
            });
          });
        } finally {
          clearTimeout(timer);
          if (!completed) { controller.abort(); response?.destroy(); req.destroy(); }
        }
      })();
      pending.add(operation); void operation.finally(() => pending.delete(operation)).catch(() => {});
      return operation;
    }
    await run({ request, calls, clock });
  } finally {
    // Restore real clocks before cleanup and before the native runner records time.
    t.mock.restoreAll();
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    await cleanup(() => within(server.drainRequests(), 'Quota-clock request drain'));
    await cleanup(() => agent.destroy());
    await cleanup(() => server.closeAllConnections());
    if (server.listening) await cleanup(() => within(new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())), 'Quota-clock listener close'));
    await cleanup(() => within(Promise.allSettled([...pending]), 'Quota-clock client cleanup'));
    if (failures.length) throw new AggregateError(failures, 'Quota-clock fixture cleanup failed');
  }
}

function json(response: Response, status: number, value: unknown) {
  assert.equal(response.status, status);
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.ok(!response.text.includes(apiKey), 'Quota responses must not disclose the fixture credential');
  assert.deepEqual(JSON.parse(response.text), value);
}

async function accepted(request: () => Promise<Response>, count: number) {
  for (let i = 0; i < count; i++) json(await request(), 200, { assets: [] });
}

for (const direction of ['backward', 'forward'] as const) {
  test('HTTP quota uses monotonic expiry across a ' + direction + ' wall-clock jump', { timeout: 15000 }, async t => {
    await withHttp(t, async ({ request, clock, calls }) => {
      const first = clock.elapsed;
      await accepted(request, 239); assert.equal(calls.totals, 239);
      json(await request(), 200, { assets: [] }); assert.equal(calls.totals, 240);
      json(await request(), 429, limited); assert.equal(calls.totals, 240);

      clock.wall += direction === 'backward' ? -86_400_000 : 604_800_000;
      clock.elapsed = first + 1;
      json(await request(), 429, limited); assert.equal(calls.totals, 240);
      clock.elapsed = first + 59_999;
      json(await request(), 429, limited); assert.equal(calls.totals, 240);
      clock.elapsed = first + 60_000;
      json(await request(), 200, { assets: [] }); assert.equal(calls.totals, 241);
      await accepted(request, 239); assert.equal(calls.totals, 480);
      json(await request(), 429, limited); assert.equal(calls.totals, 480);
      assert.deepEqual(calls, { totals: 480, health: 0, unexpected: 0 });
      t.diagnostic(JSON.stringify({ wallJump: direction, acceptedPerWindow: 240, windows: 2,
        refusedBeforeElapsedMs: 59_999, resumedAtElapsedMs: 60_000, rejectedServiceCalls: 0,
        operatingSystemClockChanged: false }));
    });
  });
}

test('HTTP quota starts at the first authenticated API request and preserves health and guard precedence', {
  timeout: 15000
}, async t => {
  await withHttp(t, async ({ request, clock, calls }) => {
    const beforeAuthentication = clock.elapsed;
    for (let i = 0; i < 241; i++) json(await request('/api/totals', { Authorization: '' }), 401, { error: 'Bearer token required' });
    json(await request('/api/totals', { Host: 'foreign.invalid' }), 403, { error: 'Unrecognized host' });
    json(await request('/api/totals', { Origin: 'http://foreign.invalid' }), 403, { error: 'Cross-origin request rejected' });
    for (let i = 0; i < 241; i++) json(await request('/healthz'), 200, { status: 'ok', mode: 'rpc' });
    assert.deepEqual(calls, { totals: 0, health: 241, unexpected: 0 });

    clock.elapsed += 8000; const firstAuthenticated = clock.elapsed;
    await accepted(request, 240);
    json(await request(), 429, limited); assert.equal(calls.totals, 240);
    json(await request('/healthz'), 200, { status: 'ok', mode: 'rpc' });
    json(await request('/api/totals', { Authorization: '' }), 401, { error: 'Bearer token required' });
    json(await request('/api/totals', { Host: 'foreign.invalid' }), 403, { error: 'Unrecognized host' });
    json(await request('/api/totals', { Origin: 'http://foreign.invalid' }), 403, { error: 'Cross-origin request rejected' });
    clock.elapsed = beforeAuthentication + 60_000;
    json(await request(), 429, limited); assert.equal(calls.totals, 240);
    clock.elapsed = firstAuthenticated + 60_000;
    json(await request(), 200, { assets: [] });
    assert.deepEqual(calls, { totals: 241, health: 242, unexpected: 0 });
    t.diagnostic(JSON.stringify({ unauthorizedProbes: 242, successfulHealthProbes: 242,
      authenticatedWindowAnchor: true, capacity: 240, fixed429: true, rejectedServiceCalls: 0,
      operatingSystemClockChanged: false }));
  });
});
