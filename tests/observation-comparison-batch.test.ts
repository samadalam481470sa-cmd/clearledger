import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MAX_INDEXED_BLOCK, type IndexedBlock } from '../src/event-observation.ts';
import { compareObservationBatchFiles, compareObservationFiles, compareObservationRecord, compareObservationRecords,
  MAX_COMPARISON_BATCH_RECORDS, ObservationComparisonError, type ObservationComparisonBatchReport } from '../src/observation-comparison.ts';
import { paymentKey, type Payment } from '../src/payment.ts';
import { address, comparisonBlock, comparisonEvent, databaseDigest, hash, totalChanges,
  withComparisonFixture } from './fixtures/observation-comparison.ts';
import { startObservationComparison, stopObservationComparison,
  type ComparisonCliHandle } from './fixtures/observation-comparison-cli.ts';

type Fixture = Parameters<Parameters<typeof withComparisonFixture>[0]>[0];
const failure = 'Observation comparison stopped: explicit arguments or stored evidence are invalid\n';
const outcomes = ['match', 'contradiction', 'not-observed-in-recorded-block', 'outside-boundary', 'no-recorded-block'];
const uint256 = (2n ** 256n - 1n).toString();

function block(number: number): IndexedBlock {
  return { number, hash: hash(number.toString(16).repeat(2)),
    parentHash: hash((number - 1).toString(16).repeat(2)) };
}
function addRecord(f: Fixture, byte: string, inclusion: IndexedBlock, overrides: Partial<Payment> = {}, transactionHash = hash('aa')) {
  const payment = { ...f.payment, paymentId: hash(byte), nonce: String(parseInt(byte, 16)), ...overrides };
  const key = paymentKey(payment);
  f.financial.accept(payment, 'unused-private-batch-fingerprint-canary', '0x' + '12'.repeat(65));
  f.financial.broadcast(key, 'unused-private-batch-raw-canary', transactionHash);
  f.financial.finalize(key, inclusion.number, inclusion.hash);
  return { payment, key };
}
function snapshots(f: Fixture) { return [databaseDigest(f.financial.db), databaseDigest(f.observations.db)]; }
function changes(f: Fixture) { return [totalChanges(f.financial.db), totalChanges(f.observations.db)]; }
function assertCounts(report: ObservationComparisonBatchReport, expected: Record<string, number>) {
  assert.deepEqual(Object.keys(report.outcomeCounts).sort(), [...outcomes].sort());
  assert.deepEqual(report.outcomeCounts, expected);
  assert.equal(Object.values(report.outcomeCounts).reduce((sum, value) => sum + value, 0), report.recordCount);
  assert.equal(report.recordCount, report.records.length);
}
function assertPublic(output: string, directory: string) {
  for (const secret of ['unused-private', 'unused-comparison-signer-canary', 'unused-comparison-api-canary',
    'private-batch-invalid-key-canary', 'private-batch-corrupt-canary', 'signature', 'fingerprint', 'raw_tx', directory])
    assert.ok(!output.includes(secret), 'Only fixed diagnostics and public saved evidence may be printed');
}
async function within<T>(pending: Promise<T>, milliseconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Batch comparison process exceeded its bound')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}
async function cli(f: Fixture, keys: string[]) {
  let child: ComparisonCliHandle | undefined;
  try {
    child = startObservationComparison(['--batch', f.financialPath, f.observationPath, ...keys], f.directory,
      handle => { child = handle; }, { NODE_NO_WARNINGS: '1' });
    const exit = await within(child.exit, 25000);
    assert.equal(child.closed, true); assert.equal(child.output.spawnFailed, false);
    assert.equal(child.output.overflow, false); assert.equal(exit.signal, null);
    assertPublic(child.output.stdout + child.output.stderr, f.directory);
    return { ...exit, ...child.output };
  } finally { if (child) await stopObservationComparison(child); }
}

test('saved comparison batches preserve requested order, all five outcomes and retained review without writes', { timeout: 45000 }, async t =>
  withComparisonFixture(async f => {
    const second = addRecord(f, '72', block(6)), third = addRecord(f, '73', block(7));
    const fourth = addRecord(f, '74', block(8)), fifth = addRecord(f, '75', block(10));
    f.financial.setStatus(f.key, 'review', 'Retained batch review canary');
    let checkpoint = f.observations.checkpoint();
    for (let number = 5; number <= 9; number++) {
      const header = block(number);
      const events = number === 5 ? [comparisonEvent(header, f.payment)] : number === 6
        ? [comparisonEvent(header, second.payment, { amount: '7' })] : [];
      checkpoint = f.observations.appendBlock(checkpoint, header, events).checkpoint;
    }
    // An intentionally retained historical gap must remain distinct from a proved omission.
    f.observations.db.prepare('DELETE FROM observed_blocks WHERE number=?').run(8);
    const keys = [fifth.key, third.key, f.key, fourth.key, second.key];
    const before = snapshots(f), beforeChanges = changes(f);
    const report = compareObservationBatchFiles(f.financialPath, f.observationPath, keys);
    assert.equal(report.version, 1); assert.equal(report.scope, 'stored-public-evidence'); assert.equal(report.mode, 'batch');
    assert.deepEqual(report.records.map(record => record.recordId), keys);
    assert.deepEqual(report.records.map(record => record.outcome),
      ['outside-boundary', 'not-observed-in-recorded-block', 'match', 'no-recorded-block', 'contradiction']);
    assertCounts(report, { match: 1, contradiction: 1, 'not-observed-in-recorded-block': 1, 'outside-boundary': 1, 'no-recorded-block': 1 });
    assert.equal(report.records[2].paymentStatus, 'review');
    assert.deepEqual(report.records, keys.map(key => compareObservationFiles(f.financialPath, f.observationPath, key)));
    assert.equal(f.financial.events().filter(event => event.action === 'review').length, 1);
    const result = await cli(f, keys);
    assert.equal(result.code, 0); assert.equal(result.stderr, ''); assert.equal(result.stdout, JSON.stringify(report) + '\n');
    assert.deepEqual(snapshots(f), before); assert.deepEqual(changes(f), beforeChanges);
    t.diagnostic(JSON.stringify({ actualBatchCliInvocations: 1, recordCount: 5, distinctOutcomes: 5,
      retainedReview: true, financialAndObservationSnapshotsUnchanged: true }));
  }, { blocks: [] }));

test('ten saved comparison records retain maximum public integers within the complete CLI output bound', { timeout: 45000 }, async t =>
  withComparisonFixture(async f => {
    assert.equal(MAX_COMPARISON_BATCH_RECORDS, 10);
    const header = { number: MAX_INDEXED_BLOCK, hash: hash('55'), parentHash: hash('44') };
    f.financial.db.exec('BEGIN');
    try {
      f.financial.db.prepare('UPDATE payments SET block_number=? WHERE id=?').run(header.number, f.key);
      f.financial.db.prepare('UPDATE journals SET block_number=? WHERE payment_id=?').run(header.number, f.key);
      f.financial.db.prepare('UPDATE deployment_context SET chain_id=?').run(Number.MAX_SAFE_INTEGER);
      f.financial.db.exec('COMMIT');
    } catch (error) { f.financial.db.exec('ROLLBACK'); throw error; }
    const records = [{ key: f.key, payment: f.payment }];
    for (let index = 1; index < MAX_COMPARISON_BATCH_RECORDS; index++)
      records.push(addRecord(f, (0x71 + index).toString(16), header, { amount: uint256, nonce: uint256 }));
    const events = records.map((record, index) => comparisonEvent(header, record.payment, {
      payee: address('34'), token: address('35'), amount: (BigInt(uint256) - 1n).toString(),
      nonce: (BigInt(uint256) - 1n).toString(), transactionHash: hash('bb'),
      transactionIndex: Number.MAX_SAFE_INTEGER, logIndex: Number.MAX_SAFE_INTEGER - 9 + index
    }));
    f.observations.appendBlock(null, header, events);
    const before = snapshots(f), beforeChanges = changes(f), keys = records.map(record => record.key);
    const result = await cli(f, keys);
    assert.equal(result.code, 0); assert.equal(result.stderr, '');
    const report: ObservationComparisonBatchReport = JSON.parse(result.stdout);
    assert.deepEqual(report, compareObservationBatchFiles(f.financialPath, f.observationPath, keys));
    assertCounts(report, { match: 0, contradiction: 10, 'not-observed-in-recorded-block': 0, 'outside-boundary': 0, 'no-recorded-block': 0 });
    for (const record of report.records) {
      assert.equal(record.context.chainId, Number.MAX_SAFE_INTEGER); assert.equal(record.boundary.confirmations, 1024);
      assert.equal(record.journal.amount, uint256); assert.equal(record.journal.nonce, uint256);
      assert.equal(record.journal.blockNumber, MAX_INDEXED_BLOCK); assert.equal(record.recordedBlock?.number, MAX_INDEXED_BLOCK);
      assert.equal(record.observation?.transactionIndex, Number.MAX_SAFE_INTEGER);
      assert.deepEqual(record.differences, ['payee', 'token', 'amount', 'nonce', 'transactionHash']);
    }
    assert.equal(report.records[9].observation?.logIndex, Number.MAX_SAFE_INTEGER);
    const bytes = Buffer.byteLength(result.stdout, 'utf8');
    assert.ok(bytes > 20000 && bytes <= 24576); assert.ok(result.stdout.endsWith('\n'));
    assert.equal(result.stdout.trim().split(/\r?\n/).length, 1); assert.equal(result.overflow, false);
    assert.deepEqual(snapshots(f), before); assert.deepEqual(changes(f), beforeChanges);
    t.diagnostic(JSON.stringify({ actualBatchCliInvocations: 1, recordCount: 10, utf8BytesIncludingLf: bytes,
      utf8ByteCap: 24576, sharedRunnerOverflow: false, financialAndObservationSnapshotsUnchanged: true }));
  }, { blocks: [], payment: { amount: uint256, nonce: uint256 },
    context: { chainId: Number.MAX_SAFE_INTEGER, startBlock: MAX_INDEXED_BLOCK, confirmations: 1024 } }));

test('batch lists reject empty, oversized, duplicate, malformed and sparse keys before any database activity', async () =>
  withComparisonFixture(f => {
    const canonical = address('ab') + ':' + hash('cd');
    const sparse = new Array<string>(2); sparse[0] = canonical;
    const invalid: readonly string[][] = [[], Array.from({ length: 11 }, (_, index) => address('ab') + ':' + hash((0x80 + index).toString(16))),
      [canonical, canonical], [canonical, canonical.toUpperCase().replaceAll('0X', '0x')], [canonical, canonical + '\n'], sparse,
      [canonical, undefined as unknown as string], { 0: canonical, length: 1 } as unknown as string[]];
    let databaseAccesses = 0, pathAccesses = 0;
    const untouchedDatabase = new Proxy({} as DatabaseSync, { get() { databaseAccesses++; throw new Error('Unexpected database access'); } });
    const untouchedPath = new Proxy({}, { get() { pathAccesses++; throw new Error('Unexpected path access'); } }) as unknown as string;
    const missingFinancial = join(f.directory, 'must-not-create-financial.sqlite');
    const missingObservations = join(f.directory, 'must-not-create-observations.sqlite');
    const before = snapshots(f), beforeChanges = changes(f);
    for (const keys of invalid) {
      assert.throws(() => compareObservationRecords(untouchedDatabase, untouchedDatabase, keys), ObservationComparisonError);
      assert.throws(() => compareObservationBatchFiles(untouchedPath, untouchedPath, keys), ObservationComparisonError);
      assert.throws(() => compareObservationBatchFiles(missingFinancial, missingObservations, keys), ObservationComparisonError);
    }
    assert.equal(databaseAccesses, 0); assert.equal(pathAccesses, 0);
    assert.equal(existsSync(missingFinancial), false); assert.equal(existsSync(missingObservations), false);
    assert.deepEqual(snapshots(f), before); assert.deepEqual(changes(f), beforeChanges);
  }));

test('actual batch CLI failures on a later record produce one fixed diagnostic and no partial result or writes', { timeout: 120000 }, async t => {
  const cases = ['invalid-key', 'missing-record', 'unjournaled-record', 'corrupt-payment', 'corrupt-observation'] as const;
  for (const variant of cases) await withComparisonFixture(async f => {
    const laterBlock = { number: 6, hash: hash('66'), parentHash: comparisonBlock.hash };
    const later = addRecord(f, '72', laterBlock);
    f.observations.appendBlock(f.observations.checkpoint(), laterBlock, [comparisonEvent(laterBlock, later.payment)]);
    let lastKey = later.key;
    if (variant === 'invalid-key') lastKey = 'private-batch-invalid-key-canary';
    if (variant === 'missing-record') lastKey = address('31') + ':' + hash('79');
    if (variant === 'unjournaled-record') f.financial.db.prepare('DELETE FROM journals WHERE payment_id=?').run(later.key);
    if (variant === 'corrupt-payment') f.financial.db.prepare('UPDATE payments SET payload=? WHERE id=?').run('private-batch-corrupt-canary', later.key);
    if (variant === 'corrupt-observation') f.observations.db.prepare('UPDATE observed_events SET amount=? WHERE payment_id=?').run('7', later.payment.paymentId);
    assert.equal(compareObservationFiles(f.financialPath, f.observationPath, f.key).outcome, 'match');
    const before = snapshots(f), beforeChanges = changes(f);
    const result = await cli(f, [f.key, lastKey]);
    assert.equal(result.code, 1, variant); assert.equal(result.stdout, '', variant); assert.equal(result.stderr, failure, variant);
    assert.deepEqual(snapshots(f), before, variant); assert.deepEqual(changes(f), beforeChanges, variant);
  });
  t.diagnostic(JSON.stringify({ actualBatchCliInvocations: cases.length, naturalFailureExits: cases.length,
    failureLocations: cases, partialStdoutBytes: 0, privateDiagnosticsExposed: false, financialAndObservationSnapshotsUnchanged: true }));
});

test('same-block comparison batches select full payer and payment identities instead of shared transaction hashes', async () =>
  withComparisonFixture(f => {
    const otherPayer = addRecord(f, '71', comparisonBlock, { payer: address('36'), amount: '7', nonce: '1' });
    const otherPayment = addRecord(f, '72', comparisonBlock, { amount: '9', nonce: '2' });
    const stored = [{ key: f.key, payment: f.payment }, otherPayer, otherPayment];
    f.observations.appendBlock(null, comparisonBlock, stored.map((record, index) =>
      comparisonEvent(comparisonBlock, record.payment, { logIndex: index })));
    const before = snapshots(f), beforeChanges = changes(f), keys = [otherPayer.key, otherPayment.key, f.key];
    const report = compareObservationBatchFiles(f.financialPath, f.observationPath, keys);
    assertCounts(report, { match: 3, contradiction: 0, 'not-observed-in-recorded-block': 0, 'outside-boundary': 0, 'no-recorded-block': 0 });
    assert.deepEqual(report.records.map(record => record.recordId), keys);
    assert.deepEqual(report.records.map(record => record.observation?.logIndex), [1, 2, 0]);
    assert.deepEqual(report.records.map(record => record.observation?.amount), ['7', '9', '125000000']);
    assert.equal(report.records[0].journal.paymentId, report.records[2].journal.paymentId);
    assert.notEqual(report.records[0].journal.payer, report.records[2].journal.payer);
    for (const record of report.records) {
      assert.equal(record.recordedBlock?.eventCount, 3); assert.equal(record.observation?.transactionHash, hash('aa'));
      assert.deepEqual(record.differences, []);
    }
    assert.deepEqual(snapshots(f), before); assert.deepEqual(changes(f), beforeChanges);
  }, { blocks: [] }));

test('caller-owned batch reads retain independently pinned WAL snapshots through later commits and refusal', async () =>
  withComparisonFixture(f => {
    const laterBlock = { number: 6, hash: hash('66'), parentHash: comparisonBlock.hash };
    const later = addRecord(f, '72', laterBlock, { amount: '7' });
    const keys = [f.key, later.key];
    assert.throws(() => compareObservationRecords(f.financial.db, f.observations.db, keys), ObservationComparisonError);
    const financial = new DatabaseSync(f.financialPath, { readOnly: true });
    let observations: DatabaseSync | undefined;
    try {
      observations = new DatabaseSync(f.observationPath, { readOnly: true });
      financial.exec('BEGIN'); observations.exec('BEGIN');
      // Separate reads pin each database before separate existing WAL writers commit.
      const oldDigests = [databaseDigest(financial), databaseDigest(observations)];
      const old = compareObservationRecords(financial, observations, keys);
      assert.deepEqual(old.records.map(record => record.outcome), ['match', 'outside-boundary']);
      assert.deepEqual(old.records.map(record => record.boundary.checkpoint?.number), [5, 5]);
      assert.equal(old.records[1].paymentStatus, 'settled');
      f.financial.setStatus(later.key, 'review', 'Later committed review canary');
      f.observations.appendBlock(f.observations.checkpoint(), laterBlock, [comparisonEvent(laterBlock, later.payment)]);
      const afterWriterDigests = snapshots(f), afterWriterChanges = changes(f);
      assert.notDeepEqual(afterWriterDigests, oldDigests);
      assert.deepEqual(compareObservationRecords(financial, observations, keys), old);
      assert.deepEqual(compareObservationRecords(financial, observations, keys).records,
        keys.map(key => compareObservationRecord(financial, observations!, key)));
      assert.throws(() => compareObservationRecords(financial, observations!, [f.key, address('31') + ':' + hash('79')]), ObservationComparisonError);
      assert.throws(() => compareObservationRecords(financial, observations!, [f.key, f.key]), ObservationComparisonError);
      assert.equal(financial.isTransaction, true); assert.equal(observations.isTransaction, true);
      assert.deepEqual([databaseDigest(financial), databaseDigest(observations)], oldDigests);
      assert.deepEqual([totalChanges(financial), totalChanges(observations)], [0, 0]);
      financial.exec('COMMIT'); observations.exec('COMMIT');
      assert.equal(financial.isTransaction, false); assert.equal(observations.isTransaction, false);
      financial.exec('BEGIN'); observations.exec('BEGIN');
      const fresh = compareObservationRecords(financial, observations, keys);
      assert.deepEqual(fresh.records.map(record => record.outcome), ['match', 'match']);
      assert.deepEqual(fresh.records.map(record => record.boundary.checkpoint?.number), [6, 6]);
      assert.equal(fresh.records[1].paymentStatus, 'review');
      assert.equal(fresh.records[1].observation?.amount, '7');
      assert.deepEqual(compareObservationBatchFiles(f.financialPath, f.observationPath, keys), fresh);
      assert.equal(financial.isTransaction, true); assert.equal(observations.isTransaction, true);
      assert.deepEqual(snapshots(f), afterWriterDigests); assert.deepEqual(changes(f), afterWriterChanges);
    } finally {
      for (const database of [observations, financial]) if (database) {
        try { if (database.isTransaction) database.exec('ROLLBACK'); } finally { database.close(); }
      }
    }
  }));
