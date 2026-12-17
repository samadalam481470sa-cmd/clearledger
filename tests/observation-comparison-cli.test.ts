import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { databaseDigest, totalChanges, withComparisonFixture } from './fixtures/observation-comparison.ts';
import { startObservationComparison, stopObservationComparison,
  type ComparisonCliHandle as Child } from './fixtures/observation-comparison-cli.ts';

async function within<T>(pending: Promise<T>, timeout: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Observation comparison test exceeded its bound')), timeout);
  })]); } finally { clearTimeout(timer); }
}
async function stop(children: Child[]) {
  for (const child of children) await stopObservationComparison(child);
}
async function run(children: Child[], directory: string, args: string[], extra: Record<string, string> = {}) {
  const handle = startObservationComparison(args, directory, child => children.push(child), extra);
  const result = await within(handle.exit, 25000);
  const { stdout, stderr, overflow, spawnFailed } = handle.output;
  assert.equal(handle.closed, true); assert.equal(spawnFailed, false); assert.equal(overflow, false); assert.equal(result.signal, null);
  for (const secret of ['unused-comparison-signer-canary', 'unused-comparison-api-canary', 'private-comparison-rpc-canary'])
    assert.ok(!(stdout + stderr).includes(secret));
  return { ...result, stdout, stderr };
}

test('the actual comparison CLI reports saved matches without RPC, private output or database changes', { timeout: 45000 }, async t =>
  withComparisonFixture(async f => {
    const children: Child[] = []; let rpcCalls = 0;
    const server = createServer((_request, response) => { rpcCalls++; response.writeHead(503); response.end('Unused test endpoint'); });
    try {
      await within(new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); }), 5000);
      const rpcUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/private-comparison-rpc-canary';
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const changes = [totalChanges(f.financial.db), totalChanges(f.observations.db)];
      const result = await run(children, f.directory, [f.financialPath, f.observationPath, f.key], { RPC_URL: rpcUrl });
      assert.equal(result.code, 0); const report = JSON.parse(result.stdout);
      assert.equal(result.stdout.trim().split(/\r?\n/).length, 1); assert.equal(report.outcome, 'match');
      assert.equal(report.scope, 'stored-public-evidence'); assert.equal(report.paymentStatus, 'review');
      assert.equal(report.observation.paymentId, f.payment.paymentId); assert.equal(report.recordedBlock.eventCount, 2);
      for (const secret of ['unused-private', 'signature', 'fingerprint', 'raw_tx', f.directory])
        assert.ok(!result.stdout.includes(secret));
      assert.equal(rpcCalls, 0); assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
      assert.deepEqual([totalChanges(f.financial.db), totalChanges(f.observations.db)], changes);
      t.diagnostic(JSON.stringify({ actualCliInvocations: 1, naturalExitCode: 0, outcome: report.outcome,
        retainedReview: true, batchEvents: 2, rpcCalls, privateOutputFields: 0, financialAndObservationSnapshotsUnchanged: true }));
    } finally {
      await stop(children); server.closeAllConnections();
      if (server.listening) await within(new Promise<void>(done => server.close(() => done())), 6000);
    }
  }, { review: true, extraEvent: true }));

test('the actual comparison CLI returns a disagreement as a successful read rather than a successful settlement', { timeout: 45000 }, async () =>
  withComparisonFixture(async f => {
    const children: Child[] = [];
    try {
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const result = await run(children, f.directory, [f.financialPath, f.observationPath, f.key]);
      assert.equal(result.code, 0); const report = JSON.parse(result.stdout);
      assert.equal(report.outcome, 'contradiction'); assert.deepEqual(report.differences, ['amount']);
      assert.equal(report.journal.amount, '125000000'); assert.equal(report.observation.amount, '7');
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
    } finally { await stop(children); }
  }, { event: { amount: '7' } }));

test('the actual comparison CLI refuses invalid arguments and corrupted evidence with fixed redacted output', { timeout: 90000 }, async t =>
  withComparisonFixture(async f => {
    const children: Child[] = [];
    try {
      const missing = join(f.directory, 'not-created.sqlite');
      for (const args of [[], [missing, f.observationPath, f.key], [f.financialPath, f.observationPath, 'private-invalid-key-canary']]) {
        const result = await run(children, f.directory, args);
        assert.equal(result.code, 1); assert.equal(result.stdout, '');
        assert.deepEqual(result.stderr.split(/\r?\n/).filter(line => line.startsWith('Observation comparison stopped:')),
          ['Observation comparison stopped: explicit arguments or stored evidence are invalid']);
        assert.ok(!result.stderr.includes('private-invalid-key-canary')); assert.ok(!result.stderr.includes(f.directory));
      }
      assert.equal(existsSync(missing), false);
      f.financial.db.prepare("UPDATE payments SET payload='private-corrupt-payload-canary' WHERE id=?").run(f.key);
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const result = await run(children, f.directory, [f.financialPath, f.observationPath, f.key]);
      assert.equal(result.code, 1); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes('private-corrupt-payload-canary'));
      assert.ok(result.stderr.includes('Observation comparison stopped: explicit arguments or stored evidence are invalid'));
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
      t.diagnostic(JSON.stringify({ actualCliInvocations: children.length, naturalFailureExits: 4,
        missingDatabaseCreated: false, privateDiagnosticsExposed: false, retainedCorruptionUnchanged: true }));
    } finally { await stop(children); }
  }));

test('comparison CLI help reads no database and exits normally', { timeout: 45000 }, async () =>
  withComparisonFixture(async f => {
    const children: Child[] = [];
    try {
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const result = await run(children, f.directory, ['--help']);
      assert.equal(result.code, 0); assert.equal(result.stdout.trim(),
        'Usage: npm run compare:observation -- <financial.sqlite> <observations.sqlite> <payer:paymentId>\n' +
        'Batch: npm run compare:observation -- --batch <financial.sqlite> <observations.sqlite> <payer:paymentId>...');
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
    } finally { await stop(children); }
  }));

test('the actual comparison CLI reports an output failure when its stdout reader closes', { timeout: 90000 }, async () =>
  withComparisonFixture(async f => {
    const children: Child[] = [];
    try {
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const changes = [totalChanges(f.financial.db), totalChanges(f.observations.db)];
      const single = [f.financialPath, f.observationPath, f.key];
      const modes = [['--help'], single, ['--batch', ...single]];
      const results = [];
      for (const args of modes) {
        const handle = startObservationComparison(args, f.directory, child => children.push(child), { NODE_NO_WARNINGS: '1' });
        const stdoutReader = handle.process.stdout;
        assert.ok(stdoutReader);
        // Close the parent read endpoint immediately after launch.
        stdoutReader.destroy();
        const exit = await within(handle.exit, 25000);
        assert.equal(handle.closed, true);
        assert.equal(handle.output.spawnFailed, false);
        assert.equal(handle.output.overflow, false);
        results.push({ ...exit, stdout: handle.output.stdout, diagnostics: handle.output.stderr.trimEnd().split(/\r?\n/) });
      }
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
      assert.deepEqual([totalChanges(f.financial.db), totalChanges(f.observations.db)], changes);
      assert.deepEqual(results, modes.map(() => ({ code: 1, signal: null, stdout: '',
        diagnostics: ['Observation comparison stopped: output could not be written'] })));
    } finally { await stop(children); }
  }));
