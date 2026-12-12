import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type ObservationComparisonBatchReport, type ObservationComparisonReport } from '../src/observation-comparison.ts';
import { paymentKey, type Payment } from '../src/payment.ts';
import { comparisonBlock, comparisonContext, comparisonEvent, databaseDigest, hash, totalChanges,
  withComparisonFixture } from './fixtures/observation-comparison.ts';
import { startObservationComparison, stopObservationComparison,
  type ComparisonCliHandle } from './fixtures/observation-comparison-cli.ts';

type Fixture = Parameters<Parameters<typeof withComparisonFixture>[0]>[0];
type Mode = 'retain' | 'renew';
const laterBlock = { number: 6, hash: hash('66'), parentHash: comparisonBlock.hash };
const laterTransaction = hash('ab');
const preload = new URL('./fixtures/observation-comparison-read-gate.js', import.meta.url).href;

function expectedRecord(payment: Payment, transactionHash: string, included: typeof comparisonBlock,
  checkpoint: typeof comparisonBlock, status: 'settled' | 'review', observed: boolean): ObservationComparisonReport {
  const journal = { paymentId: payment.paymentId, payer: payment.payer.toLowerCase(), payee: payment.payee.toLowerCase(),
    token: payment.token.toLowerCase(), amount: payment.amount, nonce: payment.nonce, transactionHash,
    blockNumber: included.number, blockHash: included.hash };
  return { version: 1, scope: 'stored-public-evidence', recordId: paymentKey(payment), paymentStatus: status,
    outcome: observed ? 'match' : 'outside-boundary',
    context: { chainId: comparisonContext.chainId, genesisHash: comparisonContext.genesisHash, router: comparisonContext.router },
    boundary: { startBlock: 5, confirmations: 2, checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
      position: observed ? 'within-boundary' : 'after-checkpoint' },
    recordedBlock: observed ? { ...included, eventCount: 1 } : null, journal,
    observation: observed ? { ...journal, transactionIndex: 0, logIndex: 0 } : null, differences: [] };
}
function expectedBatch(records: ObservationComparisonReport[], matches: number): ObservationComparisonBatchReport {
  return { version: 1, scope: 'stored-public-evidence', mode: 'batch', recordCount: 2,
    outcomeCounts: { match: matches, contradiction: 0, 'not-observed-in-recorded-block': 0,
      'outside-boundary': 2 - matches, 'no-recorded-block': 0 }, records };
}
function digestPair(f: Fixture) { return [databaseDigest(f.financial.db), databaseDigest(f.observations.db)]; }
function changesPair(f: Fixture) { return [totalChanges(f.financial.db), totalChanges(f.observations.db)]; }
function versions(readers: DatabaseSync[]) { return readers.map(reader => reader.prepare('PRAGMA data_version').get()!.data_version); }
function alive(child: ComparisonCliHandle) {
  assert.equal(child.closed, false); assert.equal(child.process.exitCode, null); assert.equal(child.process.signalCode, null);
  assert.equal(typeof child.process.pid, 'number'); assert.ok(child.process.pid! > 0);
  assert.equal(child.output.spawnFailed, false); assert.equal(child.output.overflow, false);
}
function publicOutput(output: string, directory: string) {
  for (const secret of ['unused-private', 'unused-comparison-signer-canary', 'unused-comparison-api-canary',
    'signature', 'fingerprint', 'raw_tx', directory, 'COMPARISON_READ_GATE_DIRECTORY']) assert.ok(!output.includes(secret));
}
async function within<T>(pending: Promise<T>, milliseconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Actual batch snapshot wait exceeded its bound')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}
async function ready(path: string, child: ComparisonCliHandle) {
  const deadline = performance.now() + 15000;
  while (!existsSync(path)) {
    alive(child); assert.ok(performance.now() < deadline, 'Actual CLI must reach the second public payment read');
    await delay(20);
  }
  alive(child); assert.equal(child.output.stdout, ''); assert.equal(child.output.stderr, '');
  assert.ok(readFileSync(path).byteLength <= 2048);
  return JSON.parse(readFileSync(path, 'utf8'));
}
async function completed(child: ComparisonCliHandle, expected: ObservationComparisonBatchReport, directory: string) {
  const exit = await within(child.exit, 25000);
  assert.equal(child.closed, true); assert.equal(exit.code, 0); assert.equal(exit.signal, null);
  assert.equal(child.output.spawnFailed, false); assert.equal(child.output.overflow, false);
  assert.equal(child.output.stderr, ''); publicOutput(child.output.stdout + child.output.stderr, directory);
  const report: ObservationComparisonBatchReport = JSON.parse(child.output.stdout);
  assert.deepEqual(report, expected); assert.equal(child.output.stdout, JSON.stringify(report) + '\n');
  return report;
}

async function scenario(mode: Mode) {
  let evidence: object | undefined;
  await withComparisonFixture(async f => {
    const second: Payment = { ...f.payment, paymentId: hash('72'), amount: '7', nonce: '1' };
    const secondKey = paymentKey(second), keys = [f.key, secondKey];
    f.financial.accept(second, 'unused-private-snapshot-fingerprint-canary', '0x' + '12'.repeat(65));
    f.financial.broadcast(secondKey, 'unused-private-snapshot-raw-canary', laterTransaction);
    f.financial.finalize(secondKey, laterBlock.number, laterBlock.hash);
    const old = expectedBatch([expectedRecord(f.payment, hash('aa'), comparisonBlock, comparisonBlock, 'settled', true),
      expectedRecord(second, laterTransaction, laterBlock, comparisonBlock, 'settled', false)], 1);
    const current = expectedBatch([expectedRecord(f.payment, hash('aa'), comparisonBlock, laterBlock, 'settled', true),
      expectedRecord(second, laterTransaction, laterBlock, laterBlock, 'review', true)], 2);
    const mixed = expectedBatch([old.records[0], current.records[1]], 2);
    const readyPath = join(f.directory, 'batch-read-gate-ready.json');
    const releasePath = join(f.directory, 'batch-read-gate-release.json');
    writeFileSync(join(f.directory, 'batch-read-gate-target.json'), JSON.stringify({ version: 1, mode,
      firstRecordId: f.key, secondRecordId: secondKey }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const children: ComparisonCliHandle[] = [], readers: DatabaseSync[] = [];
    let gated: ComparisonCliHandle | undefined;
    function release() {
      if (gated?.process.pid && !existsSync(releasePath)) {
        const temporaryPath = join(f.directory, `batch-read-gate-release.json.${gated.process.pid}.tmp`);
        writeFileSync(temporaryPath, JSON.stringify({ pid: gated.process.pid }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        assert.equal(existsSync(releasePath), false); renameSync(temporaryPath, releasePath);
      }
    }
    try {
      readers.push(new DatabaseSync(f.financialPath, { readOnly: true }));
      readers.push(new DatabaseSync(f.observationPath, { readOnly: true }));
      const before = { digests: digestPair(f), changes: changesPair(f), versions: versions(readers) };
      gated = startObservationComparison(['--batch', f.financialPath, f.observationPath, ...keys], f.directory,
        child => { children.push(child); gated = child; },
        { NODE_NO_WARNINGS: '1', NODE_OPTIONS: '--import=' + preload, COMPARISON_READ_GATE_DIRECTORY: f.directory });
      const marker = await ready(readyPath, gated);
      assert.deepEqual(marker, { version: 1, pid: gated.process.pid, mode, boundary: 'before-second-public-payment-row',
        firstFinancial: { recordId: f.key, status: 'settled' }, firstJournal: { recordId: f.key },
        firstObservation: { recordId: f.key, blockNumber: 5, blockHash: comparisonBlock.hash },
        checkpoint: { number: 5, hash: comparisonBlock.hash }, secondRecordRead: false,
        transactions: { financial: true, observations: true } });
      publicOutput(JSON.stringify(marker), f.directory);
      assert.deepEqual(digestPair(f), before.digests); assert.deepEqual(changesPair(f), before.changes);
      assert.deepEqual(versions(readers), before.versions);
      assert.equal(existsSync(releasePath), false);
      // These separate intentional writer commits happen while the SAME reader
      // child is parked. They are excluded from the subsequent no-write baseline.
      f.financial.setStatus(secondKey, 'review', 'Concurrent saved-record review canary');
      f.observations.appendBlock(f.observations.checkpoint(), laterBlock,
        [comparisonEvent(laterBlock, second, { transactionHash: laterTransaction })]);
      const afterWriters = { digests: digestPair(f), changes: changesPair(f), versions: versions(readers) };
      for (let index = 0; index < 2; index++) {
        assert.notEqual(afterWriters.digests[index], before.digests[index]);
        assert.notEqual(afterWriters.versions[index], before.versions[index]);
        assert.ok(Number(afterWriters.changes[index]) > Number(before.changes[index]));
      }
      assert.equal(f.financial.get(secondKey)?.status, 'review'); assert.deepEqual(f.observations.checkpoint(), { number: 6, hash: laterBlock.hash });
      alive(gated); assert.equal(gated.output.stdout, ''); assert.equal(gated.output.stderr, '');
      assert.equal(existsSync(releasePath), false); release();
      const heldReport = await completed(gated, mode === 'retain' ? old : mixed, f.directory);
      if (mode === 'renew') {
        assert.throws(() => assert.deepEqual(heldReport, old), { code: 'ERR_ASSERTION' });
        assert.deepEqual(heldReport.records.map(record => record.boundary.checkpoint?.number), [5, 6]);
      } else assert.deepEqual(heldReport.records.map(record => record.boundary.checkpoint?.number), [5, 5]);
      function unchangedAfterWriters() {
        assert.deepEqual(digestPair(f), afterWriters.digests); assert.deepEqual(changesPair(f), afterWriters.changes);
        assert.deepEqual(versions(readers), afterWriters.versions);
        assert.deepEqual(readers.map(totalChanges), [0, 0]);
      }
      unchangedAfterWriters();
      // This normal child has no preload, gate directory or NODE_OPTIONS.
      const fresh = startObservationComparison(['--batch', f.financialPath, f.observationPath, ...keys], f.directory,
        child => children.push(child), { NODE_NO_WARNINGS: '1' });
      assert.notEqual(fresh.process.pid, gated.process.pid); await completed(fresh, current, f.directory);
      unchangedAfterWriters();
      evidence = { mode, actualBatchCliInvocations: children.length, distinctPids: new Set(children.map(child => child.process.pid)).size,
        naturalZeroExits: children.filter(child => child.process.exitCode === 0 && child.closed).length,
        heldCheckpoints: heldReport.records.map(record => record.boundary.checkpoint?.number), freshCheckpoints: [6, 6],
        intentionalParentWriterCommits: 2, bothWatcherVersionsChangedDuringWriterPhase: true,
        afterWriterDigestsVersionsAndParentChangesUnchanged: true, stdoutBytesBeforeRelease: 0,
        testOnlySnapshotRenewal: mode === 'renew', oldOracleRejectedNegativeControl: mode === 'renew' };
    } finally {
      const errors: unknown[] = [];
      try { release(); } catch (error) { errors.push(error); }
      for (const child of children) try { await stopObservationComparison(child); } catch (error) { errors.push(error); }
      for (const reader of readers) try { reader.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'Actual batch snapshot cleanup failed');
    }
  });
  assert.ok(evidence); return evidence;
}

test('the actual batch CLI retains file-owned snapshots across independent WAL commits before a fresh read', { timeout: 60000 }, async t => {
  t.diagnostic(JSON.stringify(await scenario('retain')));
});

test('the actual batch snapshot gate rejects a deliberately renewed transaction pair as an old-snapshot result', { timeout: 60000 }, async t => {
  t.diagnostic(JSON.stringify(await scenario('renew')));
});
