import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { id, Wallet } from 'ethers';
import { bindDatabaseContext } from '../src/database-context.ts';
import { digest, domain, paymentTypes, type Payment } from '../src/payment.ts';
import { rpcStartupNumbers } from '../src/rpc-startup-config.ts';
import { Store } from '../src/store.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const workRoot = resolve(projectRoot, '../../work');
const prefix = 'rpc-startup-numbers-';
const canary = 'PRIVATE_STARTUP_NUMBER_CANARY';
const defaults = { chainId: 31337, confirmations: 2, port: 4317, rpcTimeoutMs: 5000 };

test('RPC startup numeric defaults retain the required chain and existing server defaults', () => {
  const env = Object.freeze({ CHAIN_ID: '31337' });
  assert.deepEqual(rpcStartupNumbers(env), defaults);
  assert.deepEqual(env, { CHAIN_ID: '31337' });
  const result = rpcStartupNumbers(env); result.confirmations = 9;
  assert.deepEqual(rpcStartupNumbers(env), defaults, 'Every parse must return a separate numeric snapshot');
});

test('RPC startup numeric boundaries preserve port zero, maximum confirmations and Number-compatible spelling', () => {
  assert.deepEqual(rpcStartupNumbers({ CHAIN_ID: String(Number.MAX_SAFE_INTEGER),
    CONFIRMATIONS: String(Number.MAX_SAFE_INTEGER), PORT: '0', RPC_TIMEOUT_MS: '1' }),
  { chainId: Number.MAX_SAFE_INTEGER, confirmations: Number.MAX_SAFE_INTEGER, port: 0, rpcTimeoutMs: 1 });
  assert.deepEqual(rpcStartupNumbers({ CHAIN_ID: '1', CONFIRMATIONS: '1025', PORT: '65535', RPC_TIMEOUT_MS: '60000' }),
    { chainId: 1, confirmations: 1025, port: 65535, rpcTimeoutMs: 60000 });
  for (const spelling of [' 2 ', '0x2', '2e0', '2.0', '\n2\t'])
    assert.deepEqual(rpcStartupNumbers({ CHAIN_ID: spelling, CONFIRMATIONS: spelling,
      PORT: spelling, RPC_TIMEOUT_MS: spelling }), { chainId: 2, confirmations: 2, port: 2, rpcTimeoutMs: 2 });
  assert.equal(rpcStartupNumbers({ CHAIN_ID: '1', PORT: '' }).port, 0);
});

const invalid = [
  { field: 'CHAIN_ID', values: [undefined, '', ' ', '0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992', canary],
    message: 'Invalid chain ID' },
  { field: 'CONFIRMATIONS', values: ['', ' ', '0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992', canary],
    message: 'Invalid confirmation count' },
  { field: 'PORT', values: ['-1', '0.5', '65536', 'NaN', 'Infinity', '9007199254740992', canary],
    message: 'PORT must be an integer from 0 to 65535' },
  { field: 'RPC_TIMEOUT_MS', values: ['', ' ', '0', '-1', '1.5', '60001', 'NaN', 'Infinity', canary],
    message: 'RPC_TIMEOUT_MS must be an integer from 1 to 60000' }
] as const;
for (const input of invalid) test('RPC startup rejects unsupported numeric ' + input.field + ' with fixed diagnostics', () => {
  for (const value of input.values) {
    const expected = input.field === 'CHAIN_ID' && !value ? 'Set environment variable CHAIN_ID' : input.message;
    assert.throws(() => rpcStartupNumbers({ CHAIN_ID: '31337', [input.field]: value }), error =>
      error instanceof Error && error.message === expected && !error.message.includes(canary));
  }
});

async function within<T>(pending: Promise<T>, label: string, timeoutMs = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), timeoutMs);
  })]); } finally { clearTimeout(timer); }
}

function financialSnapshot(path: string): string {
  const reader = new DatabaseSync(path, { readOnly: true });
  const encode = (value: unknown) => JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? { sqliteInteger: item.toString() } : item);
  const rows = (sql: string) => { const statement = reader.prepare(sql); statement.setReadBigInts(true); return statement.all(); };
  try {
    reader.exec('BEGIN');
    const schema = rows('SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema ORDER BY type,name');
    const data = rows("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").map(table => {
      const name = String(table.name), quoted = '"' + name.replaceAll('"', '""') + '"';
      return { name, rows: rows('SELECT * FROM ' + quoted).map(encode).sort() };
    });
    const journalMode = rows('PRAGMA journal_mode');
    reader.exec('COMMIT');
    return createHash('sha256').update(encode({ schema, data, journalMode })).digest('hex');
  } catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
  finally { reader.close(); }
}

interface Child {
  process: ChildProcess; closed: boolean; spawnFailed: boolean; overflow: boolean; stdout: string; stderr: string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

test('the actual RPC CLI rejects invalid numeric settings before RPC, financial ownership or filesystem initialization', {
  timeout: 90000
}, async t => {
  mkdirSync(workRoot, { recursive: true });
  const directory = mkdtempSync(join(workRoot, prefix)), children: Child[] = [];
  const trap = createServer(async (req, res) => {
    rpcCalls++;
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      const wire = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const respond = (call: { id: unknown; method?: string }) => ({ jsonrpc: '2.0', id: call.id,
        result: call.method === 'eth_chainId' ? '0x7a69' : '0x' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(wire) ? wire.map(respond) : respond(wire)));
    } catch { if (!res.destroyed) { res.writeHead(400); res.end('RPC fixture request rejected'); } }
  });
  let rpcCalls = 0, completed = false, financial: Store | undefined;
  try {
    const ready = once(trap, 'listening'); trap.listen(0, '127.0.0.1');
    await within(ready, 'Numeric-config RPC trap readiness');
    const rpc = 'http://127.0.0.1:' + (trap.address() as { port: number }).port;
    const wallet = Wallet.createRandom(), router = '0x' + '11'.repeat(20);
    const existingPath = join(directory, 'existing.sqlite');
    financial = new Store(existingPath);
    bindDatabaseContext(financial.db, { chainId: 31337, genesisHash: id('startup numeric fixture genesis'), router,
      relayer: wallet.address });
    const payment: Payment = { paymentId: id('startup numeric retained record'), payer: wallet.address,
      payee: '0x' + '22'.repeat(20), token: '0x' + '33'.repeat(20), amount: '1250000', nonce: '0', deadline: '2000000000' };
    const signingDomain = domain(31337, router);
    const accepted = financial.accept(payment, digest(payment, signingDomain),
      await wallet.signTypedData(signingDomain, paymentTypes, payment));
    assert.equal(accepted.replay, false); assert.equal(accepted.row.status, 'queued');
    assert.equal(financial.db.prepare('SELECT COUNT(*) AS count FROM payments').get()?.count, 1);
    assert.equal(financial.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action='accepted'").get()?.count, 1);
    financial.close(); financial = undefined;
    const before = financialSnapshot(existingPath);
    const cases: { field: string; value: string | undefined; message: string; existing?: boolean }[] = [
      { field: 'CHAIN_ID', value: '0', message: 'Invalid chain ID' },
      { field: 'CONFIRMATIONS', value: '0', message: 'Invalid confirmation count' },
      { field: 'PORT', value: '65536', message: 'PORT must be an integer from 0 to 65535' },
      { field: 'RPC_TIMEOUT_MS', value: '0', message: 'RPC_TIMEOUT_MS must be an integer from 1 to 60000' },
      { field: 'CHAIN_ID', value: undefined, message: 'Set environment variable CHAIN_ID' },
      { field: 'CONFIRMATIONS', value: canary, message: 'Invalid confirmation count', existing: true },
      { field: 'PORT', value: '0.5', message: 'PORT must be an integer from 0 to 65535', existing: true }
    ];
    for (const [index, input] of cases.entries()) {
      const cwd = join(directory, 'case-' + index); mkdirSync(cwd);
      const temp = join(cwd, 'runtime-tmp'); mkdirSync(temp);
      const dbPath = input.existing ? existingPath : join(cwd, 'fresh.sqlite');
      const apiKey = 'numeric-startup-private-api-' + 'a'.repeat(32);
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '', ...(process.env.SystemRoot || process.env.SYSTEMROOT
          ? { SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT! } : {}),
        TSX_DISABLE_CACHE: '1', TEMP: temp, TMP: temp, TMPDIR: temp, ASSET_METADATA: '[]',
        RPC_URL: rpc, CHAIN_ID: '31337', CONFIRMATIONS: '2', PORT: '0', RPC_TIMEOUT_MS: '1000',
        RELAYER_PRIVATE_KEY: wallet.privateKey, API_KEY: apiKey, ROUTER_ADDRESS: router, DB_PATH: dbPath
      };
      if (input.value === undefined) delete env[input.field]; else env[input.field] = input.value;
      const childProcess = spawn(process.execPath, ['--import', import.meta.resolve('tsx'),
        resolve(projectRoot, 'src/server.ts')], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let child!: Child;
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done =>
        childProcess.once('close', (code, signal) => { child.closed = true; done({ code, signal }); }));
      child = { process: childProcess, closed: false, spawnFailed: false, overflow: false, stdout: '', stderr: '', exit };
      children.push(child);
      childProcess.once('error', () => { child.spawnFailed = true; });
      for (const [stream, field] of [[childProcess.stdout!, 'stdout'], [childProcess.stderr!, 'stderr']] as const) {
        stream.setEncoding('utf8'); stream.on('data', (chunk: string) => {
          if (Buffer.byteLength(child[field] + chunk) > 65536) child.overflow = true;
          child[field] = (child[field] + chunk).slice(0, 65536);
        });
      }
      const result = await within(exit, 'Invalid numeric production CLI close');
      assert.equal(result.code, 1); assert.equal(result.signal, null);
      assert.equal(child.closed, true); assert.equal(child.spawnFailed, false); assert.equal(child.overflow, false);
      assert.ok(child.stdout.length === 0, 'Invalid startup must not announce readiness');
      assert.ok(child.stderr.includes(input.message), 'Invalid numeric configuration needs its fixed field diagnostic');
      for (const privateValue of [canary, wallet.privateKey, apiKey, rpc])
        assert.ok(!child.stderr.includes(privateValue), 'Invalid startup must not disclose private configuration values');
      assert.equal(rpcCalls, 0, 'Invalid numeric configuration must stop before the first RPC exchange');
      assert.equal(existsSync(join(cwd, 'data')), false, 'Invalid numeric startup must not create the default data directory');
      assert.equal(existsSync(dbPath + '.worker-lock.sqlite'), false, 'Invalid startup must not create an ownership sidecar');
      if (!input.existing) assert.equal(existsSync(dbPath), false, 'Invalid numeric startup must not create a fresh ledger');
      assert.ok(financialSnapshot(existingPath) === before,
        'Invalid numeric startup must retain all private financial rows, context, sequence and schema');
    }
    assert.equal(new Set(children.map(child => child.process.pid)).size, cases.length);
    t.diagnostic(JSON.stringify({ actualCliLifetimes: children.length, rejectedFields: ['CHAIN_ID', 'CONFIRMATIONS', 'PORT', 'RPC_TIMEOUT_MS'],
      rpcRequests: rpcCalls, readinessAnnouncements: 0, defaultDataDirectoriesCreated: 0, freshLedgersCreated: 0,
      ownershipSidecarsCreated: 0, retainedFinancialRows: 1, retainedAcceptedAudits: 1,
      financialProjectionUnchanged: true, missingChainRejected: true, existingLedgerRefusals: 2 }));
    completed = true;
  } finally {
    const failures: unknown[] = [];
    for (const child of children) {
      try {
        if (!child.closed && child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
        await within(child.exit, 'Numeric-config child cleanup', 6000);
      } catch (error) {
        failures.push(error); child.process.unref(); child.process.stdout?.destroy(); child.process.stderr?.destroy();
      }
    }
    try { financial?.close(); } catch (error) { failures.push(error); }
    try { trap.closeAllConnections(); await within(new Promise<void>((done, fail) =>
      trap.close(error => error ? fail(error) : done())), 'Numeric-config RPC trap close'); }
    catch (error) { failures.push(error); }
    if (completed && failures.length === 0) {
      assert.ok(children.every(child => child.closed), 'Numeric-config files require every child to have closed');
      const actual = realpathSync(directory);
      assert.equal(dirname(actual), realpathSync(workRoot)); assert.equal(dirname(resolve(directory)), workRoot);
      assert.ok(basename(actual).startsWith(prefix));
      rmSync(actual, { recursive: true, force: true });
    }
    if (failures.length) throw new AggregateError(failures, 'Numeric startup fixture cleanup failed');
  }
});
