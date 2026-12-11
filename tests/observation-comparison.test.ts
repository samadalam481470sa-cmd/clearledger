import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readDatabaseContext, DatabaseContextError } from '../src/database-context.ts';
import { compareObservationFiles, compareObservationRecord, ObservationComparisonError } from '../src/observation-comparison.ts';
import { comparisonBlock, databaseDigest, hash, address, totalChanges, withComparisonFixture } from './fixtures/observation-comparison.ts';

test('a saved journal matches only its logical observation within a same-transaction batch without writes', async () =>
  withComparisonFixture(f => {
    const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
    const changes = [totalChanges(f.financial.db), totalChanges(f.observations.db)];
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'match'); assert.equal(report.scope, 'stored-public-evidence');
    assert.equal(report.recordId, f.key); assert.equal(report.paymentStatus, 'settled');
    assert.equal(report.recordedBlock?.eventCount, 2); assert.equal(report.observation?.paymentId, f.payment.paymentId);
    assert.equal(report.observation?.logIndex, 0); assert.equal(report.journal.amount, (2n ** 256n - 1n).toString());
    assert.equal(report.journal.nonce, (2n ** 256n - 1n).toString()); assert.deepEqual(report.differences, []);
    assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
    assert.deepEqual([totalChanges(f.financial.db), totalChanges(f.observations.db)], changes);
    for (const secret of ['fingerprint', 'signature', 'raw_tx', 'unused-private', f.directory])
      assert.ok(!JSON.stringify(report).includes(secret));
  }, { extraEvent: true, payment: { amount: (2n ** 256n - 1n).toString(), nonce: (2n ** 256n - 1n).toString() } }));

test('a matching saved observation does not clear a financial review or append audit evidence', async () =>
  withComparisonFixture(f => {
    const before = databaseDigest(f.financial.db);
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'match'); assert.equal(report.paymentStatus, 'review');
    assert.equal(databaseDigest(f.financial.db), before); assert.equal(f.financial.events().filter(e => e.action === 'review').length, 1);
  }, { review: true }));

test('validated public observation differences are reported without changing either database', async () => {
  for (const [field, value] of Object.entries({ payee: address('34'), token: address('35'), amount: '7', nonce: '9', transactionHash: hash('ab') })) {
    await withComparisonFixture(f => {
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
      assert.equal(report.outcome, 'contradiction'); assert.deepEqual(report.differences, [field]);
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
    }, { event: { [field]: value } });
  }
});

test('a found logical observation contradicts a different inclusion even outside the journal boundary', async () =>
  withComparisonFixture(f => {
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.boundary.position, 'before-start'); assert.equal(report.recordedBlock, null);
    assert.equal(report.outcome, 'contradiction'); assert.deepEqual(report.differences, ['blockNumber', 'blockHash']);
    assert.equal(report.observation?.blockNumber, 6);
  }, { context: { startBlock: 6 }, blocks: [{ number: 6, hash: hash('66'), parentHash: comparisonBlock.hash }], eventBlock: 6 }));

test('an absent identity in a matching recorded block is distinct from a different payer sharing its ID', async () =>
  withComparisonFixture(f => {
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'not-observed-in-recorded-block'); assert.equal(report.boundary.position, 'within-boundary');
    assert.equal(report.recordedBlock?.eventCount, 1); assert.equal(report.observation, null);
  }, { event: { payer: address('36') } }));

test('an absent event with a different recorded block hash is a contradiction rather than an omission', async () =>
  withComparisonFixture(f => {
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'contradiction'); assert.deepEqual(report.differences, ['blockHash']);
  }, { blocks: [{ ...comparisonBlock, hash: hash('56') }], includeEvent: false }));

test('no checkpoint, excluded early history and a lagging checkpoint produce outside-boundary reports', async () => {
  const cases = [
    { blocks: [], position: 'no-checkpoint' },
    { context: { startBlock: 6 }, blocks: [{ number: 6, hash: hash('66'), parentHash: comparisonBlock.hash }], position: 'before-start' },
    { context: { startBlock: 4 }, blocks: [{ number: 4, hash: hash('44'), parentHash: hash('43') }], position: 'after-checkpoint' }
  ];
  for (const { position, ...options } of cases) await withComparisonFixture(f => {
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'outside-boundary'); assert.equal(report.boundary.position, position);
    assert.equal(report.observation, null); assert.equal(report.recordedBlock, null);
  }, { ...options, includeEvent: false });
});

test('a missing recorded block inside saved boundaries never becomes a completeness claim', async () =>
  withComparisonFixture(f => {
    f.observations.db.prepare('DELETE FROM observed_blocks WHERE number=?').run(5);
    const report = compareObservationFiles(f.financialPath, f.observationPath, f.key);
    assert.equal(report.outcome, 'no-recorded-block'); assert.equal(report.boundary.position, 'within-boundary');
    assert.equal(report.recordedBlock, null); assert.equal(report.observation, null);
  }, { includeEvent: false, blocks: [comparisonBlock, { number: 6, hash: hash('66'), parentHash: comparisonBlock.hash }] }));

test('canonical hex letter case is compared as bytes while exact base-unit strings remain intact', async () =>
  withComparisonFixture(f => {
    const upper = '0x' + hash('aa').slice(2).toUpperCase();
    f.financial.db.prepare('UPDATE payments SET tx_hash=? WHERE id=?').run(upper, f.key);
    f.financial.db.prepare('UPDATE journals SET tx_hash=? WHERE payment_id=?').run(upper, f.key);
    assert.equal(compareObservationFiles(f.financialPath, f.observationPath, f.key).outcome, 'match');
  }));

test('mismatched deployment identities are refused with a fixed diagnostic and no writes', async () => {
  for (const replacement of [{ chainId: 1 }, { genesisHash: hash('12') }, { router: address('24') }])
    await withComparisonFixture(f => {
      const before = [databaseDigest(f.financial.db), databaseDigest(f.observations.db)];
      assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key), ObservationComparisonError);
      assert.deepEqual([databaseDigest(f.financial.db), databaseDigest(f.observations.db)], before);
    }, { context: replacement });
});

test('unavailable, unjournaled and inconsistent financial records are refused without repair', async () => {
  const mutations = [
    (f: Parameters<Parameters<typeof withComparisonFixture>[0]>[0]) => f.financial.db.prepare('DELETE FROM journals WHERE payment_id=?').run(f.key),
    (f: Parameters<Parameters<typeof withComparisonFixture>[0]>[0]) => f.financial.db.prepare("UPDATE payments SET payload='private-corrupt-canary' WHERE id=?").run(f.key),
    (f: Parameters<Parameters<typeof withComparisonFixture>[0]>[0]) => f.financial.db.prepare("UPDATE journals SET amount='7' WHERE payment_id=?").run(f.key),
    (f: Parameters<Parameters<typeof withComparisonFixture>[0]>[0]) => f.financial.db.prepare('UPDATE payments SET block_number=9223372036854775807 WHERE id=?').run(f.key)
  ];
  for (const mutate of mutations) await withComparisonFixture(f => {
    mutate(f); const before = databaseDigest(f.financial.db);
    assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key), error =>
      error instanceof ObservationComparisonError && !error.message.includes('private-corrupt-canary'));
    assert.equal(databaseDigest(f.financial.db), before);
  });
  await withComparisonFixture(f => assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath,
    f.key.slice(0, 43) + hash('79')), ObservationComparisonError));
});

test('unsupported financial views and malformed saved observation evidence are refused', async () => {
  await withComparisonFixture(f => {
    f.financial.db.exec('ALTER TABLE journals RENAME TO retained_journals; CREATE VIEW journals AS SELECT * FROM retained_journals;');
    const before = databaseDigest(f.financial.db);
    assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key), ObservationComparisonError);
    assert.equal(databaseDigest(f.financial.db), before);
  });
  await withComparisonFixture(f => {
    f.observations.db.exec('UPDATE observed_blocks SET event_count=0;');
    const before = databaseDigest(f.observations.db);
    assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key), ObservationComparisonError);
    assert.equal(databaseDigest(f.observations.db), before);
  });
});

test('invalid keys, absent files, duplicate paths and unbound databases never initialize storage', async () =>
  withComparisonFixture(f => {
    const missing = join(f.directory, 'missing.sqlite');
    assert.throws(() => compareObservationFiles(missing, f.observationPath, f.key), ObservationComparisonError);
    assert.equal(existsSync(missing), false);
    assert.throws(() => compareObservationFiles(f.financialPath, f.financialPath, f.key), ObservationComparisonError);
    assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key.toUpperCase()), ObservationComparisonError);
    f.financial.db.exec('DELETE FROM deployment_context;');
    const before = databaseDigest(f.financial.db);
    assert.throws(() => compareObservationFiles(f.financialPath, f.observationPath, f.key), ObservationComparisonError);
    assert.equal(databaseDigest(f.financial.db), before);
  }));

test('snapshot comparison and context reads retain caller transaction ownership on success and refusal', async () =>
  withComparisonFixture(f => {
    assert.throws(() => compareObservationRecord(f.financial.db, f.observations.db, f.key), ObservationComparisonError);
    f.financial.db.exec('BEGIN'); f.observations.db.exec('BEGIN');
    const changes = [totalChanges(f.financial.db), totalChanges(f.observations.db)];
    try {
      assert.equal(readDatabaseContext(f.financial.db).chainId, 31337);
      assert.equal(compareObservationRecord(f.financial.db, f.observations.db, f.key).outcome, 'match');
      assert.throws(() => compareObservationRecord(f.financial.db, f.observations.db, 'invalid'), ObservationComparisonError);
      assert.equal(f.financial.db.isTransaction, true); assert.equal(f.observations.db.isTransaction, true);
      assert.deepEqual([totalChanges(f.financial.db), totalChanges(f.observations.db)], changes);
      f.financial.db.exec('DELETE FROM deployment_context;');
      assert.throws(() => readDatabaseContext(f.financial.db), DatabaseContextError);
      assert.equal(f.financial.db.isTransaction, true);
    } finally { f.observations.db.exec('ROLLBACK'); f.financial.db.exec('ROLLBACK'); }
  }));
