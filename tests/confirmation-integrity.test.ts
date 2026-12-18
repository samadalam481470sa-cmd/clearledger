import { beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, Interface, Transaction, type JsonRpcProvider, type Wallet } from 'ethers';
import { Store } from '../src/store.ts';
import { computeReceiptLogsBloom } from '../src/receipt-bloom.ts';
import { PaymentService } from '../src/service.ts';
import { digest, domain, type Payment } from '../src/payment.ts';
import { withFixtureLogsBloom, fixtureRelayer, settleAbi, signedSettlement } from './fixtures/signed-settlement.ts';

// Synthetic provider evidence isolates initial-confirmation decisions. No EVM
// transfer is claimed by these fixtures; separate integration tests cover that.
const payer = '0x' + '11'.repeat(20);
const payee = '0x' + '22'.repeat(20);
const token = '0x' + '33'.repeat(20);
const routerAddress = getAddress('0x' + 'ab'.repeat(20));
const otherTxHash = '0x' + 'ef'.repeat(32);
const blockHash = '0x' + 'cd'.repeat(32);
const emptyLogsBloom = '0x' + '0'.repeat(512);
const nonzeroLogsBloom = '0x' + '0'.repeat(511) + '1';
const iface = new Interface([
  settleAbi,
  'event PaymentSettled(bytes32 indexed paymentId,address indexed payer,address indexed payee,address token,uint256 amount,uint256 nonce)'
]);
const payment: Payment = { paymentId: '0x' + '12'.repeat(32), payer, payee, token,
  amount: '125000000', nonce: '0', deadline: '2000000000' };
const deadline = Number(payment.deadline);
const signingDomain = domain(31337, routerAddress);
const signature = '0x1234';
const { raw, hash: txHash } = signedSettlement(payment, signature, routerAddress, 7);
const signedTransaction = Transaction.from(raw);
const signedGasLimit = signedTransaction.gasLimit;
const signedFeeCap = signedTransaction.maxFeePerGas!;
let store: Store;
let firstId: string;
let secondId: string | undefined;
let receipt: any;
let canonical: any;
let latest: any;
let preflights: number;
let signing: number;
let blockReads: number;

function settlementLog(overrides: Partial<Payment> = {}) {
  const p = { ...payment, ...overrides };
  return { address: routerAddress, transactionHash: txHash, transactionIndex: 0, index: 0, blockNumber: 17, blockHash,
    ...iface.encodeEventLog(iface.getEvent('PaymentSettled')!,
      [p.paymentId, p.payer, p.payee, p.token, p.amount, p.nonce]) };
}

beforeEach(() => {
  store = new Store();
  firstId = store.accept(payment, digest(payment, signingDomain), signature).row.id;
  store.broadcast(firstId, raw, txHash);
  secondId = undefined;
  receipt = withFixtureLogsBloom({ hash: txHash, type: 2, index: 0, blockNumber: 17, blockHash, status: 1, gasUsed: 125000n, gasPrice: 2n,
    cumulativeGasUsed: 125000n,
    from: fixtureRelayer.address, to: routerAddress,
    logs: [settlementLog()] });
  canonical = { number: 17, hash: blockHash, timestamp: deadline - 1, baseFeePerGas: 1n,
    gasUsed: 125_000n, gasLimit: 30_000_000n, transactions: [txHash] };
  latest = 18;
  preflights = 0; signing = 0; blockReads = 0;
});
afterEach(() => { store.close(); });

function setReceiptStatus(status: number) {
  receipt.status = status;
  if (status === 0) {
    receipt.logs = [];
    receipt.logsBloom = emptyLogsBloom;
  }
}
function queueAnother() {
  const second = { ...payment, paymentId: '0x' + '34'.repeat(32), amount: '7000000', nonce: '1' };
  secondId = store.accept(second, digest(second, signingDomain), signature).row.id;
}
function privateProjection() {
  return JSON.stringify({ payments: store.db.prepare('SELECT * FROM payments ORDER BY rowid').all(),
    journals: store.db.prepare('SELECT * FROM journals ORDER BY rowid').all(),
    audit: store.db.prepare('SELECT * FROM audit ORDER BY sequence').all(),
    sequence: store.db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(),
    schema: store.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all(),
    changes: store.db.prepare('SELECT total_changes() AS changes').get() });
}
function service(overrides: Record<string, unknown> = {}, confirmations = 2) {
  const provider = {
    getTransactionReceipt: async () => receipt,
    getBlockNumber: async () => latest,
    getBlock: async () => { blockReads++; return canonical; },
    broadcastTransaction: async () => { throw new Error('Synthetic receipt unexpectedly missing'); },
    ...overrides
  };
  const router = { interface: iface, connect() { return this; },
    settle: { staticCall: async () => { preflights++; throw new Error('Queued nonce was allocated too early'); } } };
  const relayer = { address: fixtureRelayer.address, populateTransaction: async () => { signing++; throw new Error('Unexpected queued signing'); } };
  return new PaymentService(store, provider as unknown as JsonRpcProvider, relayer as unknown as Wallet,
    router, 31337, routerAddress, confirmations);
}
async function remainsUncertain(overrides: Record<string, unknown> = {}) {
  queueAnother();
  const before = { row: store.get(firstId), audit: store.events() };
  const worker = service(overrides);
  await worker.tick();
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'broadcast');
  assert.deepEqual({ row: store.get(firstId), audit: store.events() }, before);
  assert.equal(store.get(secondId!)!.status, 'queued');
  assert.equal(store.get(secondId!)!.raw_tx, null);
  assert.equal(store.get(secondId!)!.tx_hash, null);
  assert.equal(store.journals().length, 0);
  assert.equal(preflights, 0);
  assert.equal(signing, 0);
  return worker;
}
type ConfirmationAwait = 'receipt' | 'broadcast' | 'followup' | 'head' | 'block';
function confirmationRace(phase: ConfirmationAwait, change: () => void,
  options: { initialNull?: boolean; failAfterMutation?: boolean } = {}) {
  const reads = { receipt: 0, broadcast: 0, head: 0, block: 0 };
  let enabled = true, afterMutation = '';
  async function mutate(current: ConfirmationAwait) {
    if (!enabled || current !== phase) return;
    enabled = false;
    await Promise.resolve();
    change(); afterMutation = privateProjection();
    if (options.failAfterMutation) throw new Error('Synthetic RPC outcome unavailable after mutation');
  }
  const worker = service({
    getTransactionReceipt: async () => {
      reads.receipt++;
      if (reads.receipt === 1) {
        await mutate('receipt');
        return options.initialNull || phase === 'broadcast' || phase === 'followup' ? null : receipt;
      }
      await mutate('followup'); return receipt;
    },
    broadcastTransaction: async (bytes: string) => {
      reads.broadcast++; assert.ok(bytes === raw, 'Retry sent bytes other than the original reservation');
      await mutate('broadcast'); return { hash: txHash };
    },
    getBlockNumber: async () => { reads.head++; await mutate('head'); return latest; },
    getBlock: async () => { reads.block++; blockReads++; await mutate('block'); return canonical; }
  });
  return { worker, reads, afterMutation: () => afterMutation };
}
function assertRaceStopped(race: ReturnType<typeof confirmationRace>, phase: ConfirmationAwait) {
  const expected = {
    receipt: { receipt: 1, broadcast: 0, head: 0, block: 0 },
    broadcast: { receipt: 1, broadcast: 1, head: 0, block: 0 },
    followup: { receipt: 2, broadcast: 1, head: 0, block: 0 },
    head: { receipt: 1, broadcast: 0, head: 1, block: 0 },
    block: { receipt: 1, broadcast: 0, head: 1, block: 1 }
  }[phase];
  assert.deepEqual(race.reads, expected);
  assert.ok(race.afterMutation() && privateProjection() === race.afterMutation(),
    'Confirmation wrote, repaired or rolled back the post-mutation projection');
  assert.equal(store.journals().length, 0); assert.equal(preflights, 0); assert.equal(signing, 0);
  assert.equal(store.get(secondId!)!.status, 'queued');
  assert.equal(store.get(secondId!)!.raw_tx, null); assert.equal(store.get(secondId!)!.tx_hash, null);
}
async function assertFreshRecovery(worker: PaymentService) {
  // Once the test restores the original row, the queued stub stops the tick
  // only after that original reservation has legitimately settled.
  await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
  const settled = store.get(firstId)!;
  assert.equal(settled.status, 'settled'); assert.ok(settled.raw_tx === raw && settled.tx_hash === txHash);
  assert.equal(store.journal(firstId)?.amount, payment.amount); assert.equal(store.journal(firstId)?.tx_hash, txHash);
  assert.equal(store.journals().length, 1);
  assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
  assert.equal(preflights, 1); assert.equal(signing, 0);
  assert.equal(store.get(secondId!)!.status, 'queued');
  assert.equal(store.get(secondId!)!.raw_tx, null); assert.equal(store.get(secondId!)!.tx_hash, null);
}

test('a broadcast payload rewrite during canonical block lookup cannot journal an unverified amount', async t => {
  queueAnother();
  const original = store.get(firstId)!;
  let afterMutation = '', rejected = false, mutate = true;
  const worker = service({ getBlock: async () => {
    blockReads++;
    if (mutate) {
      mutate = false;
      await Promise.resolve();
      store.db.prepare('UPDATE payments SET payload=? WHERE id=?')
        .run(JSON.stringify({ ...payment, amount: '125000001' }), firstId);
      afterMutation = privateProjection();
    }
    return canonical;
  } });
  try { await worker.tick(); } catch { rejected = true; }
  t.diagnostic(JSON.stringify({ evidence: 'synthetic SQL mutation', mutatedField: 'payload.amount',
    verifiedReceiptAmount: payment.amount, statusAfterTick: store.get(firstId)!.status,
    journalAmountAfterTick: store.journal(firstId)?.amount ?? null, journalRows: store.journals().length,
    preflights, signing, rejected, postMutationProjectionRetained: privateProjection() === afterMutation }));
  assert.equal(store.get(firstId)!.status, 'broadcast');
  assert.ok(privateProjection() === afterMutation, 'Confirmation wrote after the concurrent payload change');
  assert.equal(store.get(firstId)!.raw_tx, original.raw_tx); assert.equal(store.get(firstId)!.tx_hash, original.tx_hash);
  assert.equal(store.journals().length, 0); assert.equal(preflights, 0); assert.equal(signing, 0);
  assert.equal(store.get(secondId!)!.status, 'queued');
  assert.equal(store.get(secondId!)!.raw_tx, null); assert.equal(store.get(secondId!)!.tx_hash, null);
  assert.equal(rejected, false);
  store.db.prepare('UPDATE payments SET payload=? WHERE id=?').run(original.payload, firstId);
  await assertFreshRecovery(worker);
});

for (const phase of ['receipt', 'broadcast', 'followup', 'head'] as const) {
  test('a payload rewrite during the ' + phase + ' await holds the reservation until a fresh restored-row tick', async () => {
    queueAnother();
    const original = store.get(firstId)!;
    const race = confirmationRace(phase, () => {
      store.db.prepare('UPDATE payments SET payload=? WHERE id=?')
        .run(JSON.stringify({ ...payment, amount: '125000001' }), firstId);
    });
    await race.worker.tick(); assertRaceStopped(race, phase);
    assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
    store.db.prepare('UPDATE payments SET payload=? WHERE id=?').run(original.payload, firstId);
    await assertFreshRecovery(race.worker);
  });
}
// Cover every remaining payment field once at a selected await boundary,
// instead of repeating the same full field matrix at all five checkpoints.
for (const [phase, field, value] of [
  ['receipt', 'signature', '0x0123Abcd'], ['followup', 'fingerprint', digest(payment, domain(31338, routerAddress))],
  ['head', 'raw_tx', signedSettlement(payment, signature, routerAddress, 8).raw], ['block', 'tx_hash', otherTxHash],
  ['receipt', 'block_number', 17], ['followup', 'block_hash', blockHash],
  ['head', 'error', 'Synthetic concurrent broadcast note'],
  ['block', 'created_at', '2001-01-01T00:00:00.000Z'], ['receipt', 'updated_at', '2002-01-01T00:00:00.000Z']
] as const) {
  test('synthetic SQL ' + field + ' change during ' + phase + ' await does not resolve a stale broadcast', async () => {
    queueAnother();
    const original = store.get(firstId)!;
    const race = confirmationRace(phase, () => {
      store.db.prepare('UPDATE payments SET ' + field + '=? WHERE id=?').run(value, firstId);
    });
    await race.worker.tick(); assertRaceStopped(race, phase);
    store.db.prepare('UPDATE payments SET ' + field + '=? WHERE id=?').run(original[field], firstId);
    await assertFreshRecovery(race.worker);
  });
}

test('a synthetic SQL payment ID change during head lookup aborts the old reservation safely', async () => {
  queueAnother();
  const replacementId = firstId + '-changed';
  const race = confirmationRace('head', () => {
    store.db.prepare('UPDATE payments SET id=? WHERE id=?').run(replacementId, firstId);
  });
  await race.worker.tick(); assertRaceStopped(race, 'head');
  assert.equal(store.get(firstId), undefined);
  assert.ok(store.get(replacementId)!.raw_tx === raw && store.get(replacementId)!.tx_hash === txHash);
  store.db.prepare('UPDATE payments SET id=? WHERE id=?').run(firstId, replacementId);
  await assertFreshRecovery(race.worker);
});

for (const status of ['review', 'failed'] as const) {
  test('a supported broadcast-to-' + status + ' transition during a null initial receipt prevents any rebroadcast', async () => {
    queueAnother();
    const race = confirmationRace('receipt', () => {
      store.setStatus(firstId, status, 'Concurrent operator verification');
    }, { initialNull: true });
    await race.worker.tick(); assertRaceStopped(race, 'receipt');
    assert.equal(store.get(firstId)!.status, status);
    assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
    assert.equal(store.events().filter(event => event.action === status).length, 1);
  });
}
test('a supported review during an uncertain broadcast attempt prevents a followup receipt read', async () => {
  queueAnother();
  const race = confirmationRace('broadcast', () => {
    store.setStatus(firstId, 'review', 'Concurrent operator verification');
  }, { failAfterMutation: true });
  await race.worker.tick(); assertRaceStopped(race, 'broadcast');
  assert.equal(store.get(firstId)!.status, 'review');
  assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
});
test('a supported review during canonical block lookup is preserved without dispatching the successor', async () => {
  queueAnother();
  const race = confirmationRace('block', () => { store.setStatus(firstId, 'review', 'Concurrent operator verification'); });
  await race.worker.tick(); assertRaceStopped(race, 'block');
  assert.equal(store.get(firstId)!.status, 'review');
  assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
});
test('a payment deleted during the initial receipt lookup aborts without recreating it or dispatching queued work', async () => {
  queueAnother();
  const race = confirmationRace('receipt', () => { store.db.prepare('DELETE FROM payments WHERE id=?').run(firstId); });
  await race.worker.tick(); assertRaceStopped(race, 'receipt');
  assert.equal(store.get(firstId), undefined);
});
test('a failed head RPC after a payload mutation remains an inconclusive outcome without a block lookup', async () => {
  queueAnother();
  const race = confirmationRace('head', () => {
    store.db.prepare('UPDATE payments SET payload=? WHERE id=?')
      .run(JSON.stringify({ ...payment, amount: '125000001' }), firstId);
  }, { failAfterMutation: true });
  await race.worker.tick(); assertRaceStopped(race, 'head');
  assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
});
test('a same-value update during the followup receipt preserves normal rebroadcast recovery', async () => {
  queueAnother();
  const beforeChanges = Number(store.db.prepare('SELECT total_changes() AS count').get()!.count);
  const race = confirmationRace('followup', () => {
    store.db.prepare('UPDATE payments SET signature=signature WHERE id=?').run(firstId);
  });
  await assertFreshRecovery(race.worker);
  assert.deepEqual(race.reads, { receipt: 2, broadcast: 1, head: 2, block: 2 });
  assert.equal(Number(store.db.prepare('SELECT total_changes() AS count').get()!.count), beforeChanges + 4);
});
test('unchanged BLOB metadata does not cause reference-identity rejection during healthy confirmation', async () => {
  queueAnother();
  store.db.prepare('UPDATE payments SET error=? WHERE id=?').run(new Uint8Array([0, 1, 255]), firstId);
  const a = store.get(firstId)!.error as unknown, b = store.get(firstId)!.error as unknown;
  assert.ok(a instanceof Uint8Array && b instanceof Uint8Array); assert.notEqual(a, b); assert.deepEqual(a, b);
  const race = confirmationRace('block', () => {});
  await assertFreshRecovery(race.worker);
  assert.deepEqual(race.reads, { receipt: 1, broadcast: 0, head: 2, block: 2 });
});

for (const field of ['transactionHash', 'blockHash'] as const) {
  for (const [description, value] of [
    ['missing', undefined], ['null', null], ['malformed', '0x1234'],
    ['nonhex', '0x' + 'zz'.repeat(32)], ['different', '0x' + 'ef'.repeat(32)]
  ] as const) {
    test(description + ' matching-log ' + field + ' preserves the broadcast and queued nonce priority', async () => {
      if (value === undefined) delete receipt.logs[0][field]; else receipt.logs[0][field] = value;
      await remainsUncertain();
    });
  }
}
for (const [description, value] of [
  ['missing', undefined], ['null', null], ['negative', -1], ['fractional', 17.5],
  ['unsafe', Number.MAX_SAFE_INTEGER + 1], ['string', '17'], ['different', 18]
] as const) {
  test(description + ' matching-log block number preserves the broadcast and queued nonce priority', async () => {
    if (value === undefined) delete receipt.logs[0].blockNumber; else receipt.logs[0].blockNumber = value;
    await remainsUncertain();
  });
}

for (const [description, receiptIndex, logIndex] of [
  ['different', 0, 1], ['missing receipt', undefined, 0], ['missing log', 0, undefined],
  ['negative', -1, -1], ['fractional', 0.5, 0.5], ['unsafe', Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1]
] as const) {
  test(description + ' transaction index preserves the broadcast and queued nonce priority', async () => {
    receipt.index = receiptIndex;
    receipt.logs[0].transactionIndex = logIndex;
    await remainsUncertain();
  });
}

for (const field of ['transactionHash', 'blockHash', 'blockNumber'] as const) {
  for (const missing of [false, true]) {
    test('healing ' + (missing ? 'missing' : 'different') + ' matching-log ' + field + ' settles the same reservation once', async () => {
      const coherent = { ...receipt.logs[0] };
      const before = store.get(firstId)!;
      if (missing) delete receipt.logs[0][field];
      else receipt.logs[0][field] = field === 'blockNumber' ? 18 : '0x' + 'ef'.repeat(32);
      const worker = service();
      await worker.tick(); await worker.tick();
      assert.deepEqual(store.get(firstId), before);
      assert.equal(store.journals().length, 0);
      receipt.logs = [coherent];
      await worker.tick(); await worker.tick();
      assert.equal(store.get(firstId)!.status, 'settled');
      assert.equal(store.get(firstId)!.tx_hash, before.tx_hash);
      assert.ok(store.get(firstId)!.raw_tx === before.raw_tx, 'Healing must retain the original signed transaction');
      assert.equal(store.journals().length, 1);
      assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
      assert.equal(store.events().filter(event => event.action === 'review').length, 0);
    });
  }
}

for (const contradictoryFirst of [false, true]) {
  test('a contradictory matching candidate overrides coherent evidence in ' +
    (contradictoryFirst ? 'first' : 'last') + ' position', async () => {
    const coherent = { ...receipt.logs[0] };
    const contradictory = { ...coherent, transactionHash: '0x' + 'ef'.repeat(32) };
    receipt.logs = contradictoryFirst ? [contradictory, coherent] : [coherent, contradictory];
    await remainsUncertain();
  });
}

for (const [description, index] of [
  ['missing', undefined], ['negative', -1], ['fractional', 0.5], ['unsafe', Number.MAX_SAFE_INTEGER + 1]
] as const) {
  test(description + ' settlement log index preserves the original reservation and queue order', async () => {
    if (index === undefined) delete receipt.logs[0].index;
    else receipt.logs[0].index = index;
    await remainsUncertain();
    assert.equal(blockReads, 2);
  });
}

test('duplicate matching PaymentSettled logs keep the original reservation until the receipt is restored', async () => {
  const coherent = { ...receipt.logs[0], index: 1 };
  receipt.logs = [coherent, { ...coherent, index: 2 }];
  const worker = await remainsUncertain();
  assert.equal(blockReads, 2);

  receipt.logs = [coherent];
  // The fixture stops at successor preflight once the original reservation resolves.
  await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
  const settled = store.get(firstId)!;
  assert.equal(settled.status, 'settled');
  assert.ok(settled.raw_tx === raw && settled.tx_hash === txHash);
  assert.equal(store.journal(firstId)?.tx_hash, txHash);
  assert.equal(store.journals().length, 1);
  assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
  assert.equal(preflights, 1);
  assert.equal(signing, 0);
});

for (const [description, getLogs] of [
  ['a conflicting amount before the genuine event', () => [settlementLog({ amount: '125000001' }), settlementLog()]],
  ['a conflicting payee after the genuine event', () => [settlementLog(), settlementLog({ payee: token })]],
  ['a sole event with a conflicting nonce', () => [settlementLog({ nonce: '1' })]]
] as const) {
  test(description + ' for the same payer and payment ID keeps the original reservation', async () => {
    receipt.logs = getLogs().map((log, index) => ({ ...log, index }));
    await remainsUncertain();
    assert.equal(blockReads, 2);
  });
}

test('a sole malformed settlement event with the reserved indexed identity keeps the reservation', async () => {
  const malformed = { ...settlementLog(), data: '0x12' };
  assert.throws(() => iface.parseLog(malformed));
  receipt.logs = [malformed];
  await remainsUncertain();
  assert.equal(blockReads, 2);
});

for (const excess of ['trailing data', 'an extra topic'] as const) {
  test('matching settlement event with ' + excess + ' keeps the original reservation', async () => {
    const coherent = settlementLog();
    const malformed = excess === 'trailing data'
      ? { ...coherent, data: coherent.data + '00' }
      : { ...coherent, topics: [...coherent.topics, '0x' + '00'.repeat(32)] };
    assert.deepEqual(iface.parseLog(malformed)?.args.toArray(), iface.parseLog(coherent)?.args.toArray());
    receipt.logs = [malformed];
    await remainsUncertain();
    assert.equal(blockReads, 2);
  });
}

test('a deferred token decoding error for the reserved indexed identity overrides a genuine event', async () => {
  const coherent = settlementLog();
  // An address word with nonzero padding defers the error until token is accessed.
  const malformed = { ...coherent, data: '0x' + 'ff'.repeat(12) + coherent.data.slice(26) };
  const decoded = iface.parseLog(malformed);
  assert.ok(decoded);
  assert.equal(decoded.args.paymentId, payment.paymentId);
  assert.equal(decoded.args.payer, payment.payer);
  assert.throws(() => decoded.args.token, /deferred error/i);
  receipt.logs = [coherent, malformed];
  await remainsUncertain();
  assert.equal(blockReads, 2);
});

for (const siblingFirst of [false, true]) {
  test('another log claiming the settlement log index keeps the reservation ' +
    (siblingFirst ? 'before' : 'after') + ' the matching event', async () => {
    const coherent = settlementLog();
    const sibling = { ...coherent, address: token, topics: [], data: '0x' };
    receipt.logs = siblingFirst ? [sibling, coherent] : [coherent, sibling];
    await remainsUncertain();
    assert.equal(blockReads, 2);
  });
}

for (const siblingFirst of [true, false]) {
  test('a foreign five-topic log ' + (siblingFirst ? 'before' : 'after') +
    ' the matching event preserves the reservation until coherent evidence returns', async () => {
    const matching = { ...settlementLog(), index: siblingFirst ? 1 : 0 };
    const foreign = { ...settlementLog(), address: token, index: siblingFirst ? 0 : 1, data: '0x',
      topics: Array.from({ length: 5 }, (_, index) => '0x' + String(index + 1).padStart(64, '0')) };
    // Splitting an emitter's topics into LOG1 entries preserves the bloom's bit union.
    const logsBloom = withFixtureLogsBloom({ logs: [matching,
      ...foreign.topics.map(topic => ({ ...foreign, topics: [topic] }))] }).logsBloom;
    receipt = { ...receipt, logs: siblingFirst ? [foreign, matching] : [matching, foreign], logsBloom };
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    foreign.topics = foreign.topics.slice(0, 4);
    receipt = withFixtureLogsBloom(receipt);
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.equal(store.get(firstId)!.status, 'settled');
    assert.equal(store.get(firstId)!.raw_tx, raw); assert.equal(store.get(firstId)!.tx_hash, txHash);
    assert.equal(store.get(secondId!)!.status, 'queued');
    assert.equal(store.journal(firstId)?.tx_hash, txHash); assert.equal(store.journals().length, 1);
    assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
    assert.equal(preflights, 1); assert.equal(signing, 0);
  });
}

for (const topicCount of [0, 4]) {
  test('a valid foreign ' + topicCount + '-topic log does not block confirmation', async () => {
    const matching = settlementLog();
    const foreign = { ...matching, address: token, index: 1, data: '0x',
      topics: Array.from({ length: topicCount }, (_, index) => '0x' + String(index + 1).padStart(64, '0')) };
    receipt = withFixtureLogsBloom({ ...receipt, logs: [matching, foreign] });
    await service().tick();
    assert.equal(store.get(firstId)!.status, 'settled'); assert.equal(store.journals().length, 1);
    assert.equal(store.get(firstId)!.raw_tx, raw); assert.equal(store.get(firstId)!.tx_hash, txHash);
  });
}

test('a coherent matching event remains accepted alongside unrelated contracts and malformed nonmatching logs', async () => {
  const coherent = receipt.logs[0];
  receipt.logs = [{ address: routerAddress, topics: ['0x' + '12'.repeat(32)], data: '0x12' },
    { ...coherent, address: payee, index: -1, transactionHash: '0x' + 'ef'.repeat(32) },
    { ...settlementLog({ paymentId: '0x' + '78'.repeat(32) }), index: 2, data: '0x12' }, coherent];
  receipt = withFixtureLogsBloom(receipt);
  await service().tick();
  assert.equal(store.get(firstId)!.status, 'settled');
  assert.equal(store.journals().length, 1);
});

for (const status of [0, 1]) {
  for (const field of ['from', 'to'] as const) {
    for (const [description, value] of [
      ['missing', undefined], ['null', null], ['different', payee]
    ] as const) {
      test(description + ' receipt ' + field + ' preserves the status-' + status + ' broadcast', async () => {
        setReceiptStatus(status);
        if (value === undefined) delete receipt[field];
        else receipt[field] = value;
        await remainsUncertain();
        assert.equal(blockReads, 0);
      });
    }
  }
}

for (const status of [0, 1]) {
  for (const [description, hash] of [
    ['wrong transaction', '0x' + 'ef'.repeat(32)],
    ['missing transaction', undefined],
    ['malformed transaction', '0x1234']
  ] as const) {
    test(description + ' hash on status ' + status + ' cannot fail or settle the persisted broadcast', async () => {
      setReceiptStatus(status);
      receipt.hash = hash;
      await remainsUncertain();
    });
  }
}

for (const [description, value] of [
  ['missing', undefined], ['null', null], ['negative', -1], ['fractional', 17.5],
  ['unsafe integer', Number.MAX_SAFE_INTEGER + 1], ['string', '17']
] as const) {
  test(description + ' receipt block number cannot become journal provenance', async () => {
    receipt.blockNumber = value;
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

for (const [description, hash] of [
  ['missing', undefined], ['malformed', '0x1234'], ['nonhex', '0x' + 'zz'.repeat(32)]
] as const) {
  test(description + ' receipt block hash remains retryable without journaling', async () => {
    receipt.blockHash = hash;
    await remainsUncertain();
  });
}

for (const [description, height] of [
  ['behind receipt', 16], ['missing', undefined], ['negative', -1], ['fractional', 18.5],
  ['unsafe', Number.MAX_SAFE_INTEGER + 1], ['NaN', NaN], ['string', '18']
] as const) {
  test(description + ' latest head cannot provide confirmation depth', async () => {
    latest = height;
    await remainsUncertain();
  });
}

for (const status of [0, 1]) {
  for (const [description, block] of [
    ['missing canonical block', null],
    ['wrong canonical height', { number: 18, hash: blockHash }],
    ['wrong canonical hash', { number: 17, hash: '0x' + 'ef'.repeat(32) }],
    ['malformed canonical hash', { number: 17, hash: 'not-a-block-hash' }]
  ] as const) {
    test(description + ' keeps status ' + status + ' broadcast unresolved', async () => {
      setReceiptStatus(status);
      canonical = block === null ? null : { ...canonical, ...block };
      await remainsUncertain();
    });
  }
}

for (const [description, timestamp] of [
  ['missing', undefined], ['negative', -1], ['fractional', deadline - 0.5], ['late', deadline + 1]
] as const) {
  test('a ' + description + ' block timestamp holds broadcast until it is corrected to the signed deadline', async () => {
    if (timestamp === undefined) delete canonical.timestamp;
    else canonical.timestamp = timestamp;
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    canonical.timestamp = deadline;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.equal(store.get(firstId)!.status, 'settled');
    assert.equal(store.get(firstId)!.raw_tx, raw);
    assert.equal(store.journal(firstId)?.tx_hash, txHash);
    assert.equal(store.journals().length, 1);
    assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
    assert.equal(blockReads, 4);
  });
}

for (const [description, timestamp] of [
  ['missing', undefined], ['null', null], ['negative', -1], ['fractional', deadline - 0.5],
  ['unsafe', Number.MAX_SAFE_INTEGER + 1], ['NaN', NaN], ['infinite', Infinity],
  ['string-valued', String(deadline)], ['bigint-valued', BigInt(deadline)], ['boolean-valued', true]
] as const) {
  test('a ' + description + ' canonical revert block timestamp retains the exact reservation until valid late evidence returns', async t => {
    setReceiptStatus(0);
    if (timestamp === undefined) delete canonical.timestamp;
    else canonical.timestamp = timestamp;
    queueAnother();
    const before = privateProjection(), original = store.get(firstId)!;
    const worker = service();
    let rejectedTicks = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await worker.tick(); } catch { rejectedTicks++; }
    }
    t.diagnostic(JSON.stringify({ evidence: 'synthetic', receiptStatus: 0, canonicalTimestamp: description,
      statusAfterTwoTicks: store.get(firstId)!.status, failedAuditEvents: store.events().filter(event => event.action === 'failed').length,
      queuedStatus: store.get(secondId!)!.status, preflights, signing, rejectedTicks }));
    assert.equal(store.get(firstId)!.status, 'broadcast');
    assert.ok(privateProjection() === before, 'Incomplete canonical evidence changed the private SQLite projection');
    assert.equal(store.get(firstId)!.raw_tx, original.raw_tx); assert.equal(store.get(firstId)!.tx_hash, original.tx_hash);
    assert.equal(store.get(secondId!)!.status, 'queued');
    assert.equal(store.get(secondId!)!.raw_tx, null); assert.equal(store.get(secondId!)!.tx_hash, null);
    assert.equal(store.journals().length, 0); assert.equal(preflights, 0); assert.equal(signing, 0); assert.equal(rejectedTicks, 0);
    assert.equal(blockReads, 2);

    canonical.timestamp = deadline + 1;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const failed = store.get(firstId)!;
    assert.equal(failed.status, 'failed'); assert.equal(failed.error, 'Transaction reverted on chain');
    assert.equal(failed.raw_tx, original.raw_tx); assert.equal(failed.tx_hash, original.tx_hash);
    assert.equal(store.journals().length, 0);
    assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
    assert.equal(preflights, 1); assert.equal(signing, 0); assert.equal(blockReads, 4);
    const resolved = privateProjection();
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.ok(privateProjection() === resolved, 'Retrying the proven revert changed its resolved projection');
    assert.equal(store.get(secondId!)!.status, 'queued');
    assert.equal(store.get(secondId!)!.raw_tx, null); assert.equal(store.get(secondId!)!.tx_hash, null);
    assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
    assert.equal(preflights, 2); assert.equal(signing, 0); assert.equal(blockReads, 4);
  });
}

for (const [description, timestamp] of [['zero', 0], ['maximum safe integer', Number.MAX_SAFE_INTEGER]] as const) {
  test('a valid ' + description + ' canonical timestamp permits a synthetic revert exactly once', async () => {
    setReceiptStatus(0);
    canonical.timestamp = timestamp;
    const original = store.get(firstId)!;
    const worker = service();
    await worker.tick(); await worker.tick();
    const failed = store.get(firstId)!;
    assert.equal(failed.status, 'failed'); assert.equal(failed.error, 'Transaction reverted on chain');
    assert.equal(failed.raw_tx, original.raw_tx); assert.equal(failed.tx_hash, original.tx_hash);
    assert.equal(store.journals().length, 0);
    assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
    const resolved = privateProjection();
    await worker.tick();
    assert.ok(privateProjection() === resolved, 'A repeated synthetic revert changed its resolved projection');
    assert.equal(preflights, 0); assert.equal(signing, 0); assert.equal(blockReads, 2);
  });
}

for (const status of [0, 1]) {
  for (const [description, index, transactions] of [
    ['missing canonical transaction list', 0, undefined],
    ['non-array canonical transaction list', 0, { 0: txHash }],
    ['empty canonical transaction list', 0, []],
    ['out-of-range canonical transaction slot', 1, [txHash]],
    ['malformed hash at the canonical transaction slot', 0, ['0x1234']],
    ['reserved hash at a different canonical transaction slot', 1, [txHash, otherTxHash]]
  ] as const) {
    test(description + ' keeps status ' + status + ' broadcast unresolved', async () => {
      setReceiptStatus(status);
      receipt.index = index;
      if (index > 0) receipt.cumulativeGasUsed += 21_000n;
      if (status === 1) receipt.logs[0].transactionIndex = index;
      canonical.transactions = transactions;
      await remainsUncertain();
      assert.equal(blockReads, 2);
    });
  }
}

for (const status of [0, 1]) {
  test('duplicate transaction hash keeps status ' + status + ' unresolved until the block list is restored', async () => {
    setReceiptStatus(status);
    canonical.transactions = [txHash, otherTxHash, '0x' + txHash.slice(2).toUpperCase()];
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    canonical.transactions = [txHash, otherTxHash];
    canonical.gasUsed = 146_000n;
    // The stub stops when the successor reaches preflight after the reservation resolves.
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const outcome = status === 1 ? 'settled' : 'failed';
    const resolved = store.get(firstId)!;
    assert.equal(resolved.status, outcome);
    assert.ok(resolved.raw_tx === raw && resolved.tx_hash === txHash);
    assert.equal(store.events().filter(event => event.action === outcome).length, 1);
    assert.equal(store.journals().length, status);
    assert.equal(preflights, 1);
    assert.equal(signing, 0);
  });
}

for (const [description, index] of [
  ['missing', undefined], ['negative', -1], ['fractional', 0.5],
  ['unsafe', Number.MAX_SAFE_INTEGER + 1], ['string', '0']
] as const) {
  test(description + ' revert receipt index preserves the broadcast before block reads', async () => {
    setReceiptStatus(0);
    receipt.index = index;
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

for (const status of [undefined, null, 2, -1, '0', '1']) {
  test('unknown receipt status ' + String(status) + ' is not a proven revert', async () => {
    receipt.status = status;
    await remainsUncertain();
  });
}

for (const method of ['getTransactionReceipt', 'getBlockNumber', 'getBlock']) {
  test(method + ' RPC failure preserves signed evidence and blocks subsequent nonce preparation', async () => {
    await remainsUncertain({ [method]: async () => { throw new Error('Synthetic upstream RPC outage'); } });
  });
}

for (const [description, logs] of [['missing', undefined], ['null', null], ['non-array', {}]] as const) {
  test(description + ' success logs remain uncertain provider evidence', async () => {
    receipt.logs = logs;
    await remainsUncertain();
  });
}

for (const status of [0, 1]) {
  for (const [label, gasUsed] of [
    ['missing', undefined], ['zero', 0n], ['negative', -1n],
    ['number instead of bigint', 125000], ['above the signed limit', signedGasLimit + 1n]
  ] as const) {
    test(label + ' gasUsed leaves status-' + status + ' receipt unresolved', async () => {
      setReceiptStatus(status);
      if (gasUsed === undefined) delete receipt.gasUsed;
      else receipt.gasUsed = gasUsed;
      if (typeof gasUsed === 'bigint') receipt.cumulativeGasUsed = gasUsed;
      await remainsUncertain();
      assert.equal(blockReads, 0);
    });
  }

  test('gasUsed equal to the signed limit permits status-' + status + ' confirmation', async () => {
    setReceiptStatus(status);
    receipt.gasUsed = signedGasLimit;
    receipt.cumulativeGasUsed = signedGasLimit;
    canonical.gasUsed = signedGasLimit;
    await service().tick();
    assert.equal(store.get(firstId)!.status, status === 1 ? 'settled' : 'failed');
    assert.equal(store.journals().length, status);
    assert.equal(blockReads, 2);
  });
}

for (const [description, overrides] of [
  ['missing gas used', { gasUsed: undefined }], ['number-valued gas used', { gasUsed: Number(signedGasLimit) }],
  ['missing gas limit', { gasLimit: undefined }], ['number-valued gas limit', { gasLimit: Number(signedGasLimit) }],
  ['zero gas used', { gasUsed: 0n }], ['gas used above the limit', { gasUsed: signedGasLimit + 1n }]
] as const) {
  test('confirmation waits with ' + description + ' until the block gas capacity agrees', async () => {
    receipt.gasUsed = signedGasLimit;
    receipt.cumulativeGasUsed = signedGasLimit;
    const fullBlock = { ...canonical, gasUsed: signedGasLimit, gasLimit: signedGasLimit };
    canonical = { ...fullBlock, ...overrides };
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    canonical = fullBlock;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.equal(store.get(firstId)!.status, 'settled');
    assert.equal(store.get(firstId)!.raw_tx, raw);
    assert.equal(store.journal(firstId)?.tx_hash, txHash);
    assert.equal(store.journals().length, 1);
    assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
    assert.equal(blockReads, 4);
  });
}

for (const status of [0, 1]) {
  test('status-' + status + ' requires a nonnegative bigint gas price and accepts one below the signed cap', async () => {
    setReceiptStatus(status);
    delete receipt.gasPrice;
    const worker = await remainsUncertain();
    assert.equal(blockReads, 0);

    receipt.gasPrice = -1n;
    await worker.tick();
    assert.equal(store.get(firstId)!.status, 'broadcast');
    assert.equal(store.get(secondId!)!.status, 'queued');
    assert.equal(store.journals().length, 0);
    assert.equal(preflights, 0);
    assert.equal(blockReads, 0);

    receipt.gasPrice = 1n;
    canonical.baseFeePerGas = 0n;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const outcome = status === 1 ? 'settled' : 'failed';
    assert.equal(store.get(firstId)!.status, outcome);
    assert.equal(store.get(firstId)!.raw_tx, raw);
    assert.equal(store.journals().length, status);
    assert.equal(store.events().filter(event => event.action === outcome).length, 1);
    assert.equal(blockReads, 2);
  });
}

for (const [description, baseFee] of [
  ['a missing base fee', undefined], ['a negative base fee', -1n],
  ['a base fee above the signed cap', signedFeeCap + 1n]
] as const) {
  test('confirmation waits with ' + description + ' before accepting a capped price', async () => {
    if (baseFee === undefined) delete canonical.baseFeePerGas;
    else canonical.baseFeePerGas = baseFee;
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    // A block base fee at the cap leaves no room for the signed priority fee.
    canonical.baseFeePerGas = signedFeeCap;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.equal(store.get(firstId)!.status, 'settled');
    assert.equal(store.get(firstId)!.raw_tx, raw);
    assert.equal(store.journal(firstId)?.tx_hash, txHash);
    assert.equal(store.journals().length, 1);
    assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
    assert.equal(blockReads, 4);
  });
}

for (const status of [0, 1]) {
  for (const [description, cumulative] of [
    ['missing', undefined], ['a number', 125000], ['one unit below gas used', 124999n],
    ['one unit above gas used', 125001n]
  ] as const) {
    test('index-zero status-' + status + ' receipt with ' + description + ' cumulative gas stays unresolved', async () => {
      setReceiptStatus(status);
      receipt.cumulativeGasUsed = cumulative;
      await remainsUncertain();
      assert.equal(blockReads, 0);
    });
  }

  test('later status-' + status + ' receipt must account for preceding gas before resolving', async () => {
    setReceiptStatus(status);
    receipt.index = 1;
    if (status === 1) receipt.logs[0].transactionIndex = 1;
    canonical.transactions = [otherTxHash, txHash];
    const worker = await remainsUncertain();
    assert.equal(blockReads, 0);

    receipt.cumulativeGasUsed = signedGasLimit + 21_000n;
    canonical.gasUsed = receipt.cumulativeGasUsed;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const outcome = status === 1 ? 'settled' : 'failed';
    assert.equal(store.get(firstId)!.status, outcome);
    assert.equal(store.get(firstId)!.raw_tx, raw);
    assert.equal(store.journals().length, status);
    assert.equal(store.events().filter(event => event.action === outcome).length, 1);
  });
}

test('receipt cumulative gas above twice the block total preserves the successful reservation', async () => {
  receipt.gasUsed = 125_001n;
  receipt.cumulativeGasUsed = 125_001n;
  canonical.gasUsed = 62_500n;
  await remainsUncertain();
});

test('receipt cumulative gas above twice the block total cannot prove a revert', async () => {
  setReceiptStatus(0);
  receipt.gasUsed = 125_001n;
  receipt.cumulativeGasUsed = 125_001n;
  canonical.gasUsed = 62_500n;
  await remainsUncertain();
});

function setGasEvidence(index: number, transactions: readonly string[], cumulative: bigint, total: bigint) {
  receipt.index = index;
  receipt.gasUsed = index === 0 ? cumulative : 125_000n;
  receipt.cumulativeGasUsed = cumulative;
  receipt.logs = receipt.logs.map((log: any) => ({ ...log, transactionIndex: index }));
  canonical = { ...canonical, transactions: [...transactions], gasUsed: total,
    gasLimit: total > 30_000_000n ? total : 30_000_000n };
}

for (const status of [0, 1]) {
  test('a later status-' + status + ' receipt above twice the block gas total preserves queue priority', async () => {
    setReceiptStatus(status);
    setGasEvidence(1, [otherTxHash, txHash], 146_000n, 72_999n);
    const worker = await remainsUncertain();
    assert.equal(blockReads, 2);

    canonical.gasUsed = receipt.cumulativeGasUsed / 2n;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const outcome = status === 1 ? 'settled' : 'failed';
    assert.equal(store.get(firstId)!.status, outcome);
    assert.equal(store.get(firstId)!.raw_tx, raw); assert.equal(store.get(firstId)!.tx_hash, txHash);
    assert.equal(store.journals().length, status);
    assert.equal(store.events().filter(event => event.action === outcome).length, 1);
  });

  for (const [description, index, transactions, cumulative, total] of [
    ['sole transaction at the total', 0, [txHash], 125_000n, 125_000n],
    ['sole transaction below the total', 0, [txHash], 125_000n, 125_001n],
    ['sole receipt using 70k gas with a 60k header', 0, [txHash], 70_000n, 60_000n],
    ['sole receipt exactly twice the header total', 0, [txHash], 125_000n, 62_500n],
    ['first transaction below the total', 0, [txHash, otherTxHash], 125_000n, 146_000n],
    ['middle transaction below the total', 1, [otherTxHash, txHash, '0x' + '98'.repeat(32)], 146_000n, 167_000n],
    ['last transaction at the total', 1, [otherTxHash, txHash], 146_000n, 146_000n],
    ['last transaction below the total', 1, [otherTxHash, txHash], 146_000n, 146_001n],
    ['last receipt exactly twice the header total', 1, [otherTxHash, txHash], 146_000n, 73_000n]
  ] as const) {
    test(description + ' remains eligible for status-' + status + ' confirmation', async () => {
      setReceiptStatus(status);
      setGasEvidence(index, transactions, cumulative, total);
      await service().tick();
      const outcome = status === 1 ? 'settled' : 'failed';
      assert.equal(store.get(firstId)!.status, outcome);
      assert.equal(store.get(firstId)!.raw_tx, raw); assert.equal(store.get(firstId)!.tx_hash, txHash);
      assert.equal(store.journals().length, status);
      assert.equal(store.events().filter(event => event.action === outcome).length, 1);
    });
  }

  test('status-' + status + ' doubled gas ceiling rejects one-bigint-unit excess beyond Number precision', async () => {
    setReceiptStatus(status);
    const total = 2n ** 53n;
    const bound = 2n * total;
    assert.equal(Number(bound + 1n), Number(bound), 'Control must lose the unit if coerced to number');
    setGasEvidence(1, [otherTxHash, txHash], bound + 1n, total);
    await remainsUncertain();
    assert.equal(blockReads, 2);
  });

  test('status-' + status + ' doubled gas ceiling accepts exact bigint equality beyond Number precision', async () => {
    setReceiptStatus(status);
    const total = 2n ** 53n;
    setGasEvidence(1, [otherTxHash, txHash], 2n * total, total);
    await service().tick();
    assert.equal(store.get(firstId)!.status, status === 1 ? 'settled' : 'failed');
    assert.equal(store.journals().length, status);
    assert.equal(store.get(firstId)!.raw_tx, raw); assert.equal(store.get(firstId)!.tx_hash, txHash);
  });
}

for (const status of [0, 1]) {
  for (const [label, type] of [['legacy', 0], ['access-list', 1], ['unsupported', 3], ['missing', undefined]] as const) {
    test(label + ' receipt type cannot resolve a signed type-2 status-' + status + ' reservation', async () => {
      setReceiptStatus(status);
      receipt.type = type;
      await remainsUncertain();
      assert.equal(blockReads, 0);
    });
  }
}

for (const field of ['blobGasUsed', 'blobGasPrice'] as const) {
  test('a reported revert with zero ' + field + ' waits for ordinary receipt evidence', async () => {
    setReceiptStatus(0);
    receipt[field] = 0n;
    const worker = await remainsUncertain();
    assert.equal(blockReads, 0);

    receipt[field] = null;
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    const failed = store.get(firstId)!;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'Transaction reverted on chain');
    assert.equal(failed.raw_tx, raw);
    assert.equal(failed.tx_hash, txHash);
    assert.equal(store.journals().length, 0);
    assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
    assert.equal(blockReads, 2);
  });
}

test('a reported revert claiming a creation address waits for consistent call evidence', async () => {
  setReceiptStatus(0);
  receipt.contractAddress = '0x' + '45'.repeat(20);
  let headReads = 0;
  const worker = await remainsUncertain({ getBlockNumber: async () => { headReads++; return latest; } });
  assert.equal(headReads, 0);
  assert.equal(blockReads, 0);

  receipt.contractAddress = null;
  // The fixture's queued preflight stub stops the tick after confirmation.
  await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
  const failed = store.get(firstId)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Transaction reverted on chain');
  assert.ok(failed.raw_tx === raw && failed.tx_hash === txHash);
  await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
  assert.deepEqual(store.get(firstId), failed);
  assert.equal(headReads, 2);
  assert.equal(blockReads, 2);
  assert.equal(store.journals().length, 0);
  assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
});

for (const kind of ['matching', 'unrelated']) {
  test('a reported revert with ' + kind + ' log evidence retains the reservation', async () => {
    const log = receipt.logs[0];
    setReceiptStatus(0);
    receipt.logs = [kind === 'matching' ? log : { ...log, address: payee }];
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

for (const [description, logs] of [['missing', undefined], ['null', null], ['non-array', {}]] as const) {
  test(description + ' reported revert logs retain the reservation', async () => {
    setReceiptStatus(0);
    if (logs === undefined) delete receipt.logs; else receipt.logs = logs;
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

for (const [description, bloom] of [
  ['nonzero', nonzeroLogsBloom], ['missing', undefined], ['null', null],
  ['short', '0x00'], ['nonhex', '0x' + 'z'.repeat(512)]
] as const) {
  test(description + ' reported revert log bloom retains the reservation', async () => {
    setReceiptStatus(0);
    if (bloom === undefined) delete receipt.logsBloom; else receipt.logsBloom = bloom;
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

test('restoring reported revert log evidence fails the original reservation once', async () => {
  setReceiptStatus(0);
  receipt.logsBloom = nonzeroLogsBloom;
  const before = { row: store.get(firstId), audit: store.events() };
  const worker = service();
  await worker.tick(); await worker.tick();
  assert.deepEqual({ row: store.get(firstId), audit: store.events() }, before);
  receipt.logsBloom = emptyLogsBloom;
  await worker.tick(); await worker.tick();
  assert.equal(store.get(firstId)!.status, 'failed');
  assert.equal(store.get(firstId)!.raw_tx, before.row!.raw_tx);
  assert.equal(store.get(firstId)!.tx_hash, before.row!.tx_hash);
  assert.equal(store.journals().length, 0);
  assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
});

for (const [label, bloom] of [
  ['missing', undefined], ['null', null], ['short', '0x01'], ['long', '0x' + '01'.repeat(257)],
  ['nonhex', '0x' + 'gg'.repeat(256)], ['zero with a matching log', emptyLogsBloom]
] as const) {
  test('successful receipt with ' + label + ' bloom preserves the reservation before block reads', async () => {
    receipt.logsBloom = bloom;
    await remainsUncertain();
    assert.equal(blockReads, 0);
  });
}

test('successful receipt with a nonzero bloom and no logs preserves the reservation before block reads', async () => {
  receipt.logs = [];
  await remainsUncertain();
  assert.equal(blockReads, 0);
});

test('a canonical success with an explicit empty log array enters review once', async () => {
  receipt.logs = [];
  receipt.logsBloom = emptyLogsBloom;
  const worker = service();
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'review');
  assert.equal(store.journals().length, 0);
  assert.equal(store.events().filter(event => event.action === 'review').length, 1);
  await worker.tick();
  assert.equal(store.events().filter(event => event.action === 'review').length, 1);
});

test('receipt bloom matches the Besu vector with an all-zero topic', () => {
  const logs = [{ address: '0x095e7baea6a6c7c4c2dfeb977efac326af552d87', topics: ['0x' + '00'.repeat(32)] }];
  const expected = new Uint8Array(256);
  for (const [position, value] of [[8, 16], [100, 2], [110, 8], [168, 4], [222, 32], [228, 64]]) {
    expected[position] = value;
  }
  assert.equal(computeReceiptLogsBloom(logs), '0x' + Buffer.from(expected).toString('hex'));
});

test('unsafe or nonpositive confirmation policies are rejected before receipt processing', () => {
  for (const confirmations of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => service({}, confirmations), /Invalid confirmation count/);
});

test('a matching revert after the deadline fails once depth and canonical evidence agree', async () => {
  setReceiptStatus(0);
  latest = 17;
  const worker = service();
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'broadcast');
  assert.equal(store.events().filter(event => event.action === 'failed').length, 0);
  latest = 18;
  canonical = null;
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'broadcast');
  canonical = { number: 17, hash: blockHash, timestamp: deadline + 1, baseFeePerGas: 1n,
    gasUsed: 125_000n, gasLimit: 30_000_000n, transactions: [txHash] };
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'failed');
  assert.equal(store.get(firstId)!.tx_hash, txHash);
  assert.equal(store.journals().length, 0);
  assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
  await worker.tick();
  assert.equal(store.events().filter(event => event.action === 'failed').length, 1);
});

test('successful receipt waits for confirmation depth and then journals once', async () => {
  latest = 17;
  const worker = service();
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'broadcast');
  assert.equal(store.journals().length, 0);
  latest = 18;
  await worker.tick();
  await worker.tick();
  assert.equal(store.get(firstId)!.status, 'settled');
  assert.equal(store.journals().length, 1);
  assert.equal(store.events().filter(event => event.action === 'settled').length, 1);
});

for (const outcome of ['settled', 'failed', 'review'] as const) {
  test('confirmation depth loss during canonical block lookup postpones ' + outcome, async () => {
    if (outcome === 'failed') setReceiptStatus(0);
    if (outcome === 'review') {
      receipt.logs = [];
      receipt.logsBloom = emptyLogsBloom;
    }
    queueAnother();
    const before = privateProjection();
    const worker = service({ getBlock: async (number: number) => {
      assert.equal(number, canonical.number);
      blockReads++;
      if (blockReads === 1) {
        await Promise.resolve();
        latest = canonical.number;
      }
      return canonical;
    } });

    const firstTick = await Promise.allSettled([worker.tick()]);
    assert.equal(store.get(firstId)!.status, 'broadcast');
    assert.equal(firstTick[0].status, 'fulfilled');
    await worker.tick();
    assert.equal(latest, 17);
    assert.equal(blockReads, 1);
    assert.ok(privateProjection() === before, 'Depth loss changed the durable reservation or queued successor');
    assert.equal(preflights, 0);
    assert.equal(signing, 0);

    latest = 18;
    // Once the reservation resolves, the fixture stops the still-queued successor at preflight.
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.equal(store.get(firstId)!.status, outcome);
    assert.ok(store.get(firstId)!.raw_tx === raw && store.get(firstId)!.tx_hash === txHash);
    assert.equal(store.journals().length, outcome === 'settled' ? 1 : 0);
    if (outcome === 'settled') {
      assert.equal(store.journal(firstId)!.tx_hash, txHash);
      assert.equal(store.journal(firstId)!.amount, payment.amount);
    }
    assert.equal(store.get(secondId!)!.status, 'queued');
    assert.equal(store.get(secondId!)!.raw_tx, null);
    assert.equal(store.get(secondId!)!.tx_hash, null);
    assert.equal(store.events().filter(event => event.action === outcome).length, 1);
    const recovered = privateProjection();
    await assert.rejects(worker.tick(), /Queued nonce was allocated too early/);
    assert.ok(privateProjection() === recovered, 'Retry changed an already resolved reservation');
    assert.equal(signing, 0);
  });
}

test('canonical replacement during confirmation depth refresh preserves the broadcast', async () => {
  queueAnother();
  const before = privateProjection();
  const replacementHash = '0x' + '89'.repeat(32);
  let headReads = 0;
  const worker = service({ getBlockNumber: async () => {
    headReads++;
    if (headReads === 2) {
      await Promise.resolve();
      canonical = { ...canonical, hash: replacementHash };
    }
    return latest;
  } });

  const firstTick = await Promise.allSettled([worker.tick()]);
  assert.equal(store.get(firstId)!.status, 'broadcast');
  assert.equal(firstTick[0].status, 'fulfilled');
  assert.equal(headReads, 2);
  assert.equal(blockReads, 2);
  assert.ok(privateProjection() === before, 'Replacement block changed the durable reservation or queued successor');
  assert.equal(preflights, 0);
  assert.equal(signing, 0);

  receipt.blockHash = replacementHash;
  receipt.logs[0].blockHash = replacementHash;
  await assertFreshRecovery(worker);
  assert.equal(store.journal(firstId)!.block_hash, replacementHash);
});

test('matching receipt addresses, hashes and event bytes remain valid across hexadecimal case', async () => {
  receipt.from = fixtureRelayer.address.toLowerCase();
  receipt.to = routerAddress.toLowerCase();
  const uppercaseHash = '0x' + txHash.slice(2).toUpperCase();
  receipt.hash = uppercaseHash;
  receipt.blockHash = '0x' + 'Cd'.repeat(32);
  canonical.hash = '0x' + 'cD'.repeat(32);
  receipt.index = 1;
  receipt.cumulativeGasUsed += 21_000n;
  receipt.logs[0].transactionIndex = 1;
  canonical.transactions = [otherTxHash, uppercaseHash];
  canonical.gasUsed = receipt.cumulativeGasUsed;
  receipt.logs[0].transactionHash = uppercaseHash;
  receipt.logs[0].blockHash = '0x' + 'cD'.repeat(32);
  const uppercaseHex = (hex: string) => '0x' + hex.slice(2).toUpperCase();
  receipt.logs[0].topics = receipt.logs[0].topics.map(uppercaseHex);
  receipt.logs[0].data = uppercaseHex(receipt.logs[0].data);
  receipt.logsBloom = uppercaseHex(receipt.logsBloom);
  await service().tick();
  assert.equal(store.get(firstId)!.status, 'settled');
  assert.equal(store.get(firstId)!.tx_hash, txHash);
  assert.equal(store.get(firstId)!.block_hash!.toLowerCase(), blockHash);
  assert.equal(store.journals().length, 1);
});
