import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get, type IncomingHttpHeaders } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeServer } from '../src/http.ts';
import { type PaymentService } from '../src/service.ts';

// Real IPv4 loopback HTTP and fixture files with a synthetic service. These
// checks make no browser, EVM, RPC, or broader filesystem-security claim.
const workRoot = resolve(fileURLToPath(new URL('../', import.meta.url)), '../../work');
const fixturePrefix = 'http-static-assets-fixture-';
const index = '<!doctype html><title>Static fixture</title><p>dashboard</p>\n';
const script = 'export const label = "fixture λ";\n';
const css = 'body { color: #123456; }\n';
const encodedScript = 'export const name = "space asset";\n';
const binary = Buffer.from([0, 255, 128, 1, 13, 10, 0, 42]);
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
};
interface Response { status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }

async function within<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

async function request(port: number, path: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('GET ' + path + ' timed out after 1500ms')), 1500);
  let response: import('node:http').IncomingMessage | undefined;
  const req = get({ hostname: '127.0.0.1', port, path, agent: false, signal: controller.signal });
  try {
    return await new Promise<Response>((resolveResponse, reject) => {
      req.once('error', error => reject(controller.signal.aborted ? controller.signal.reason : error));
      req.once('response', res => {
        response = res;
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.once('error', reject);
        res.once('aborted', () => reject(new Error('GET ' + path + ' response aborted')));
        res.once('end', () => resolveResponse({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
    });
  } finally {
    clearTimeout(timer);
    response?.destroy();
    req.destroy();
  }
}

function assertHeaders(response: Response, contentType: string) {
  assert.equal(response.headers['content-type'], contentType);
  for (const [name, value] of Object.entries(securityHeaders)) assert.equal(response.headers[name], value, name);
}

async function withStaticHttp(run: (port: number) => Promise<void>) {
  const previousCwd = process.cwd();
  mkdirSync(workRoot, { recursive: true });
  const fixtureRoot = mkdtempSync(resolve(workRoot, fixturePrefix));
  let server: ReturnType<typeof makeServer> | undefined;
  const calls = { rpc: 0, accept: 0, reconcile: 0, demo: 0, store: 0, publicRow: 0 };
  const unexpected = (name: keyof typeof calls): never => { calls[name]++; throw new Error('Unexpected static request service call: ' + name); };
  const service = {
    provider: { getBlockNumber: async () => unexpected('rpc'), getBlock: async () => unexpected('rpc') },
    accept: async () => unexpected('accept'), reconcile: async () => unexpected('reconcile'),
    publicRow: () => unexpected('publicRow'),
    store: new Proxy({}, { get: () => unexpected('store') })
  } as unknown as PaymentService;
  try {
    mkdirSync(resolve(fixtureRoot, 'dist/assets'), { recursive: true });
    writeFileSync(resolve(fixtureRoot, 'dist/index.html'), index);
    writeFileSync(resolve(fixtureRoot, 'dist/assets/app.js'), script);
    writeFileSync(resolve(fixtureRoot, 'dist/assets/site.css'), css);
    writeFileSync(resolve(fixtureRoot, 'dist/assets/space name.js'), encodedScript);
    writeFileSync(resolve(fixtureRoot, 'dist/assets/data.bin'), binary);
    // The project test command runs files serially; this fixture changes cwd
    // only for its own server lifetime and always restores the caller's cwd.
    process.chdir(fixtureRoot);
    server = makeServer({ service, apiKey: 'static-fixture-key', port: 0, mode: 'rpc',
      demoPayment: async () => unexpected('demo') });
    server.listen(0, '127.0.0.1');
    await within(once(server, 'listening'), 'Static HTTP readiness');
    await run((server.address() as { port: number }).port);
    assert.deepEqual(calls, { rpc: 0, accept: 0, reconcile: 0, demo: 0, store: 0, publicRow: 0 });
  } finally {
    const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    if (server) {
      await cleanup(() => within(server!.drainRequests(), 'Static HTTP drain'));
      await cleanup(() => server!.closeAllConnections());
      if (server.listening) await cleanup(() => within(new Promise<void>((resolveClose, rejectClose) =>
        server!.close(error => error ? rejectClose(error) : resolveClose())), 'Static HTTP close'));
    }
    await cleanup(() => process.chdir(previousCwd));
    await cleanup(() => {
      assert.equal(dirname(fixtureRoot), workRoot);
      assert.ok(basename(fixtureRoot).startsWith(fixturePrefix));
      rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    });
    if (failures.length) throw new AggregateError(failures, 'Static HTTP fixture cleanup failed');
  }
}

test('static assets complete with preserved bytes and headers, including directory errors', { timeout: 12000 }, async t => {
  await withStaticHttp(async port => {
    for (const asset of [
      { path: '/', type: 'text/html', body: Buffer.from(index) },
      { path: '/index.html', type: 'text/html', body: Buffer.from(index) },
      { path: '/assets/app.js', type: 'text/javascript', body: Buffer.from(script) },
      { path: '/assets/site.css', type: 'text/css', body: Buffer.from(css) },
      { path: '/assets/data.bin', type: 'application/octet-stream', body: binary },
      { path: '/assets/space%20name.js', type: 'text/javascript', body: Buffer.from(encodedScript) }
    ]) await t.test('serves ' + asset.path, async () => {
      const response = await request(port, asset.path);
      assert.equal(response.status, 200);
      assertHeaders(response, asset.type);
      assert.deepEqual(response.body, asset.body);
    });

    for (const path of ['/assets', '/assets/']) await t.test('completes directory ' + path + ' as a fixed 404', async () => {
      const response = await request(port, path);
      assert.equal(response.status, 404);
      assertHeaders(response, 'application/json; charset=utf-8');
      assert.deepEqual(JSON.parse(response.body.toString('utf8')), { error: 'Not found' });
    });

    for (const path of ['/assets/missing.css', '/assets/app.js/child']) await t.test('missing or non-directory path ' + path + ' retains the fixed build diagnostic', async () => {
      const response = await request(port, path);
      assert.equal(response.status, 404);
      assertHeaders(response, 'application/json; charset=utf-8');
      assert.deepEqual(JSON.parse(response.body.toString('utf8')), { error: 'Build the dashboard with npm run build' });
    });

    await t.test('a valid request stays healthy after directory and missing requests', async () => {
      const response = await request(port, '/index.html');
      assert.equal(response.status, 200);
      assertHeaders(response, 'text/html');
      assert.deepEqual(response.body, Buffer.from(index));
    });
  });
});
