import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ContractFactory, id, type ContractTransactionResponse } from 'ethers';
import solc from 'solc';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { EventObservationStore } from '../src/event-index-store.ts';
import { bindDatabaseContext } from '../src/database-context.ts';
import { digest, domain, paymentTypes, type Payment } from '../src/payment.ts';
import { createRpcProvider } from '../src/rpc.ts';
import { Store } from '../src/store.ts';
import { startEventIndexer as startIndexer, stopEventIndexer as stopChild,
  type IndexerCliHandle as ChildHandle } from './fixtures/event-indexer-cli.ts';
import { rpcProxy } from './fixtures/rpc-proxy.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const workRoot = resolve(projectRoot, '../../work');
const scratchPrefix = 'event-indexer-rpc-';

async function within<T>(pending: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

function databaseSnapshot(db: DatabaseSync) {
  const rows = (sql: string) => {
    const statement = db.prepare(sql); statement.setReadBigInts(true);
    return statement.all();
  };
  const encode = (value: unknown) => JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? { sqliteInteger: item.toString() } : item);
  const schema = rows('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
  const tables = rows("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name");
  const data = tables.map(table => {
    const name = String(table.name), identifier = '"' + name.replaceAll('"', '""') + '"';
    return { name, rows: rows('SELECT * FROM ' + identifier).map(encode).sort() };
  });
  return createHash('sha256').update(encode({ schema, data })).digest('hex');
}

function compileBatchSettler() {
  const result = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources: { 'BatchSettler.sol': {
      content: readFileSync(new URL('./fixtures/BatchSettler.sol', import.meta.url), 'utf8')
    } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } }
  })));
  if ((result.errors ?? []).some((error: { severity: string }) => error.severity === 'error'))
    throw new Error('Batch settlement test fixture could not compile');
  const item = result.contracts?.['BatchSettler.sol']?.BatchSettler;
  if (!item?.abi || !item.evm?.bytecode?.object) throw new Error('Batch settlement test fixture is unavailable');
  return { abi: item.abi, bytecode: '0x' + item.evm.bytecode.object };
}

test('the event indexer CLI retains same-transaction settlements across restart and refuses a replaced canonical checkpoint', {
  timeout: 180000
}, async t => {
  const children: ChildHandle[] = [], requests = new Set<Promise<unknown>>();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let financial: Store | undefined, observed: EventObservationStore | undefined;
  let directory: string | undefined, cleaning = false, completed = false;
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 10000, 'Direct development-chain request'); }
  try {
    compile(); const artifact = compileBatchSettler();
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    chain = await within(startup, 45000, 'Development-chain startup');
    assert.ok(chain, 'The development chain must start before cleanup');
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, scratchPrefix));
    const runtimeTemp = join(directory, 'runtime-tmp'); mkdirSync(runtimeTemp);
    const observationPath = join(directory, 'observations.sqlite'), financialPath = join(directory, 'financial.sqlite');
    financial = new Store(financialPath);
    const financialBefore = databaseSnapshot(financial.db);
    const financialChanges = financial.db.prepare('SELECT total_changes() AS n').get()!.n;
    const routerAddress = await rpc(chain.router.getAddress()) as string;
    const genesis = await rpc(chain.provider.getBlock(0)); assert.ok(genesis?.hash);
    const context = { chainId: 31337, genesisHash: genesis.hash, router: routerAddress, startBlock: 0, confirmations: 2 };
    const common = { RPC_URL: chain.provider._getConnection().url, CHAIN_ID: '31337', ROUTER_ADDRESS: routerAddress,
      INDEXER_DB_PATH: observationPath, INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64',
      RPC_TIMEOUT_MS: '5000', DB_PATH: financialPath, TEMP: runtimeTemp, TMP: runtimeTemp, TMPDIR: runtimeTemp };
    async function run(extra: Record<string, string | undefined> = {}, expectedCode = 0) {
      const handle = startIndexer({ ...common, ...extra }, child => children.push(child));
      const exit = await within(handle.exit, 35000, 'One-pass event indexer');
      assert.equal(exit.code, expectedCode, 'The one-pass event indexer must exit with the expected result');
      assert.equal(exit.signal, null); assert.equal(handle.closed, true);
      assert.equal(handle.output.spawnFailed, false); assert.equal(handle.output.overflow, false);
      for (const marker of ['unused-indexer-signer-sentinel', 'unused-indexer-api-sentinel'])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker), 'Indexer output exposed irrelevant credentials');
      return handle;
    }
    const missingPath = await run({ INDEXER_DB_PATH: undefined }, 1);
    assert.ok(missingPath.output.stderr.includes('Event indexing stopped:'), 'Missing explicit indexer path needs a fixed refusal');
    assert.ok(databaseSnapshot(financial.db) === financialBefore, 'Missing indexer path must not fall back to the financial database');
    const batch: any = await rpc(new ContractFactory(artifact.abi, artifact.bytecode, chain.admin).deploy());
    await rpc(batch.waitForDeployment());
    const batchAddress = await rpc(batch.getAddress());
    const grant = await rpc(chain.router.grantRole(await rpc(chain.router.SETTLER_ROLE()), batchAddress)) as ContractTransactionResponse;
    await rpc(grant.wait());
    const latest = await rpc(chain.provider.getBlock('latest')); assert.ok(latest);
    const payerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const payeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const snapshot = await rpc(chain.provider.send('evm_snapshot', []));
    const payments: Payment[] = [
      { paymentId: id('indexer-batch-one'), payer: chain.payer.address, payee: chain.payee.address,
        token: String(chain.token.target), amount: '1000000', nonce: '0', deadline: String(latest.timestamp + 3600) },
      { paymentId: id('indexer-batch-two'), payer: chain.payer.address, payee: chain.payee.address,
        token: String(chain.token.target), amount: '2000000', nonce: '1', deadline: String(latest.timestamp + 3600) }
    ];
    const signatures = await Promise.all(payments.map(payment => chain!.payer.signTypedData(domain(31337, routerAddress), paymentTypes, payment)));
    const tx = await rpc(batch.connect(chain.relayer).settleBatch(routerAddress, payments, signatures)) as ContractTransactionResponse;
    const receipt = await rpc(tx.wait()); assert.ok(receipt?.status === 1);
    const topic = chain.router.interface.getEvent('PaymentSettled').topicHash as string;
    const settlementLogs = receipt.logs.filter((log: { address: string; topics: readonly string[] }) =>
      log.address.toLowerCase() === routerAddress.toLowerCase() && log.topics[0] === topic);
    assert.equal(settlementLogs.length, 2, 'The authorized fixture must emit two settlements in one outer transaction');
    assert.equal(await rpc(chain.token.balanceOf(chain.payer.address)), payerBalance - 3000000n);
    assert.equal(await rpc(chain.token.balanceOf(chain.payee.address)), payeeBalance + 3000000n);
    assert.equal(await rpc(chain.router.nonces(chain.payer.address)), 2n);
    await rpc(chain.provider.send('evm_mine', []));
    const nativeNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    function result(handle: ChildHandle) {
      const lines = handle.output.stdout.split(/\r?\n/).filter(line => line.startsWith('{'));
      assert.equal(lines.length, 1, 'Successful indexer output must contain one public report');
      const report = JSON.parse(lines[0]) as { result: string; fromBlock: number; nextBlock: number;
        indexedBlocks: number; indexedEvents: number; confirmedHead: number | null; checkpoint: { number: number; hash: string } | null };
      assert.equal(report.result, 'indexed'); return report;
    }
    const first = result(await run({ INDEX_MAX_BLOCKS: '1' }));
    assert.equal(first.fromBlock, 0); assert.equal(first.indexedBlocks, 1); assert.equal(first.indexedEvents, 0);
    assert.equal(first.nextBlock, 1); assert.equal(first.checkpoint?.number, 0);
    assert.equal(first.checkpoint?.hash, genesis.hash.toLowerCase());
    observed = new EventObservationStore(observationPath, context);
    assert.equal(observed.eventsForBlock(0).length, 0); observed.close(); observed = undefined;
    const resumed = result(await run());
    assert.equal(resumed.fromBlock, 1); assert.equal(resumed.indexedEvents, 2);
    assert.equal(resumed.checkpoint?.number, receipt.blockNumber);
    assert.equal(resumed.nextBlock, receipt.blockNumber + 1);
    observed = new EventObservationStore(observationPath, context);
    const events = observed.eventsForBlock(receipt.blockNumber);
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(event => event.paymentId), payments.map(payment => payment.paymentId));
    assert.deepEqual(events.map(event => event.amount), ['1000000', '2000000']);
    assert.deepEqual(events.map(event => event.nonce), ['0', '1']);
    assert.deepEqual(events.map(event => event.logIndex), settlementLogs.map((log: { index: number }) => log.index));
    assert.equal(new Set(events.map(event => event.logIndex)).size, 2);
    assert.ok(events.every(event => event.transactionHash === receipt.hash.toLowerCase() &&
      event.transactionIndex === receipt.index && event.blockHash === receipt.blockHash.toLowerCase()),
    'Both observations must retain their original shared transaction and distinct log positions');
    const retained = databaseSnapshot(observed.db), checkpoint = observed.checkpoint(); assert.ok(checkpoint);
    observed.close(); observed = undefined;
    const repeated = result(await run());
    assert.equal(repeated.indexedBlocks, 0); assert.equal(repeated.indexedEvents, 0);
    assert.deepEqual(repeated.checkpoint, checkpoint);
    observed = new EventObservationStore(observationPath, context);
    assert.ok(databaseSnapshot(observed.db) === retained, 'A caught-up CLI restart must preserve the complete indexed projection');
    observed.close(); observed = undefined;
    const afterIndexNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    assert.deepEqual(afterIndexNonces, nativeNonces, 'Indexing must consume no additional mined native nonce');
    assert.equal(await rpc(chain.provider.send('evm_revert', [snapshot])), true);
    await rpc(chain.provider.send('evm_increaseTime', [5]));
    const replacementTarget = checkpoint.number + context.confirmations - 1;
    const replacementDeadline = performance.now() + 15000;
    let replacementHead = await rpc(chain.provider.getBlockNumber());
    for (let mines = 0; replacementHead < replacementTarget && mines < 64; mines++) {
      if (t.signal.aborted || performance.now() >= replacementDeadline)
        throw new Error('Alternate-chain mining exceeded its test bound');
      await rpc(chain.provider.send('evm_mine', []));
      replacementHead = await rpc(chain.provider.getBlockNumber());
    }
    assert.ok(replacementHead >= replacementTarget, 'The alternate chain must reach the retained confirmation horizon');
    const replacement = await rpc(chain.provider.getBlock(checkpoint.number)); assert.ok(replacement?.hash);
    assert.notEqual(replacement.hash.toLowerCase(), checkpoint.hash);
    assert.equal(await rpc(chain.provider.getTransactionReceipt(receipt.hash)), null);
    assert.equal(await rpc(chain.token.balanceOf(chain.payee.address)), payeeBalance);
    assert.equal(await rpc(chain.router.nonces(chain.payer.address)), 0n);
    const refused = await run({}, 1);
    assert.ok(refused.output.stderr.includes(
      'Event indexing stopped: indexed checkpoint is no longer canonical; retained observations need review'),
    'A replaced canonical checkpoint must produce the fixed reorganization refusal');
    observed = new EventObservationStore(observationPath, context);
    assert.ok(databaseSnapshot(observed.db) === retained, 'Reorganization refusal must retain every observation and checkpoint');
    assert.deepEqual(observed.checkpoint(), checkpoint);
    assert.equal(observed.eventsForBlock(receipt.blockNumber).length, 2);
    assert.ok(databaseSnapshot(financial.db) === financialBefore, 'Indexer work must not change financial schema, records or audit');
    assert.equal(financial.db.prepare('SELECT total_changes() AS n').get()!.n, financialChanges);
    assert.equal(financial.list().length, 0); assert.equal(financial.journals().length, 0); assert.equal(financial.events().length, 0);
    t.diagnostic(JSON.stringify({ cliLifetimes: children.length, directBatchSettlements: 2,
      sharedTransactionHash: true, distinctLogPositions: true, firstEmptyBlockCommitted: true,
      resumedFromBlock: 1, replayAddedEvents: 0, canonicalCheckpointReplacementDetected: true,
      retainedObservationEvents: 2, financialRecords: 0, financialProjectionUnchanged: true,
      indexerNativeNonceUnchanged: true }));
    completed = true;
  } finally {
    cleaning = true; const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => stopChild(child));
    await cleanup(() => within(Promise.all(children.map(child => child.exit)), 6000, 'Every indexer child close'));
    await cleanup(() => observed?.close()); await cleanup(() => financial?.close());
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 8000, 'Development-chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Development-chain close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 8000, 'Direct request cleanup'));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => child.closed), 'Observation files require every child to have closed');
      const absolute = realpathSync(directory!);
      assert.equal(dirname(absolute), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot); assert.ok(basename(absolute).startsWith(scratchPrefix));
      rmSync(absolute, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Event indexer native cleanup failed');
  }
});

// The preload parks the real one-shot entry point immediately before native
// append COMMIT. This models one process crash, not power loss or a chain reorg.
test('the actual event indexer CLI rolls back an interrupted multi-event block and resumes its original checkpoint once', {
  timeout: 180000
}, async t => {
  const children: ChildHandle[] = [], requests = new Set<Promise<unknown>>();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let financial: Store | undefined, observed: EventObservationStore | undefined;
  let directory: string | undefined, cleaning = false, completed = false;
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 10000, 'Direct development-chain request'); }
  try {
    compile(); const artifact = compileBatchSettler();
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    chain = await within(startup, 45000, 'Development-chain startup');
    assert.ok(chain, 'The development chain must start before cleanup');
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, scratchPrefix));
    const runtimeTemp = join(directory, 'runtime-tmp'); mkdirSync(runtimeTemp);
    const observationPath = join(directory, 'observations.sqlite'), financialPath = join(directory, 'financial.sqlite');
    financial = new Store(financialPath);
    const routerAddress = await rpc(chain.router.getAddress()) as string;
    const genesis = await rpc(chain.provider.getBlock(0)); assert.ok(genesis?.hash);
    const context = { chainId: 31337, genesisHash: genesis.hash, router: routerAddress, startBlock: 0, confirmations: 2 };
    const common = { RPC_URL: chain.provider._getConnection().url, CHAIN_ID: '31337', ROUTER_ADDRESS: routerAddress,
      INDEXER_DB_PATH: observationPath, INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64',
      RPC_TIMEOUT_MS: '5000', DB_PATH: financialPath, TEMP: runtimeTemp, TMP: runtimeTemp, TMPDIR: runtimeTemp };
    function verifyOutput(handle: ChildHandle) {
      assert.equal(handle.output.spawnFailed, false); assert.equal(handle.output.overflow, false);
      for (const marker of ['unused-indexer-signer-sentinel', 'unused-indexer-api-sentinel'])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker), 'Indexer output exposed irrelevant credentials');
    }
    async function run(extra: Record<string, string> = {}) {
      const handle = startIndexer({ ...common, ...extra }, child => children.push(child));
      const exit = await within(handle.exit, 35000, 'One-pass event indexer');
      assert.equal(exit.code, 0, 'The normal event indexer must exit zero');
      assert.equal(exit.signal, null); assert.equal(handle.closed, true); verifyOutput(handle);
      const lines = handle.output.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, 'Successful indexing must emit one public report');
      const report = JSON.parse(lines[0]) as { result: string; fromBlock: number; nextBlock: number;
        indexedBlocks: number; indexedEvents: number; confirmedHead: number; checkpoint: { number: number; hash: string } };
      assert.equal(report.result, 'indexed'); return { handle, report };
    }
    const batch: any = await rpc(new ContractFactory(artifact.abi, artifact.bytecode, chain.admin).deploy());
    await rpc(batch.waitForDeployment());
    const grant = await rpc(chain.router.grantRole(await rpc(chain.router.SETTLER_ROLE()), await rpc(batch.getAddress()))) as ContractTransactionResponse;
    await rpc(grant.wait());
    const latest = await rpc(chain.provider.getBlock('latest')); assert.ok(latest);
    const payerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const payeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const payments: Payment[] = [
      { paymentId: id('indexer-crash-batch-one'), payer: chain.payer.address, payee: chain.payee.address,
        token: String(chain.token.target), amount: '1000000', nonce: '0', deadline: String(latest.timestamp + 3600) },
      { paymentId: id('indexer-crash-batch-two'), payer: chain.payer.address, payee: chain.payee.address,
        token: String(chain.token.target), amount: '2000000', nonce: '1', deadline: String(latest.timestamp + 3600) }
    ];
    const signingDomain = domain(31337, routerAddress);
    const signatures = await Promise.all(payments.map(payment => chain!.payer.signTypedData(signingDomain, paymentTypes, payment)));
    // This queued signed row is deliberate: observing its external settlement
    // must neither reconcile it nor expose its private acceptance fields.
    const accepted = financial.accept(payments[0], digest(payments[0], signingDomain), signatures[0]);
    const financialBefore = databaseSnapshot(financial.db);
    const financialChanges = financial.db.prepare('SELECT total_changes() AS n').get()!.n;
    const tx = await rpc(batch.connect(chain.relayer).settleBatch(routerAddress, payments, signatures)) as ContractTransactionResponse;
    const receipt = await rpc(tx.wait()); assert.ok(receipt?.status === 1);
    const topic = chain.router.interface.getEvent('PaymentSettled').topicHash as string;
    const logs = receipt.logs.filter((log: { address: string; topics: readonly string[] }) =>
      log.address.toLowerCase() === routerAddress.toLowerCase() && log.topics[0] === topic);
    assert.equal(logs.length, 2); assert.ok(receipt.blockNumber > 0 && receipt.blockNumber <= 64);
    await rpc(chain.provider.send('evm_mine', []));
    const nativeNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    async function verifyChainState() {
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payer.address)), payerBalance - 3000000n);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payee.address)), payeeBalance + 3000000n);
      assert.equal(await rpc(chain!.router.nonces(chain!.payer.address)), 2n);
      assert.deepEqual(await Promise.all([chain!.admin, chain!.relayer, chain!.payer].map(wallet =>
        rpc(chain!.provider.getTransactionCount(wallet.address, 'latest')))), nativeNonces,
      'Observer lifetimes must consume no additional mined native nonce');
    }
    await verifyChainState();
    const seeded = await run({ INDEX_MAX_BLOCKS: String(receipt.blockNumber) });
    assert.equal(seeded.report.fromBlock, 0); assert.equal(seeded.report.indexedEvents, 0);
    assert.equal(seeded.report.nextBlock, receipt.blockNumber);
    assert.equal(seeded.report.checkpoint.number, receipt.blockNumber - 1);
    function captureCommitted() {
      const reader = new DatabaseSync(observationPath, { readOnly: true });
      try {
        reader.exec('BEGIN');
        const checkpoint = reader.prepare('SELECT number,hash FROM observation_checkpoint WHERE singleton=1').get()!;
        const result = { snapshot: databaseSnapshot(reader), checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
          blocks: reader.prepare('SELECT COUNT(*) AS n FROM observed_blocks').get()!.n,
          events: reader.prepare('SELECT COUNT(*) AS n FROM observed_events').get()!.n,
          targetBlocks: reader.prepare('SELECT COUNT(*) AS n FROM observed_blocks WHERE number=?').get(receipt!.blockNumber)!.n,
          targetEvents: reader.prepare('SELECT COUNT(*) AS n FROM observed_events WHERE block_number=?').get(receipt!.blockNumber)!.n };
        reader.exec('COMMIT'); return result;
      } catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    const before = captureCommitted();
    assert.deepEqual(before.checkpoint, seeded.report.checkpoint);
    assert.equal(before.blocks, receipt.blockNumber); assert.equal(before.events, 0);
    assert.equal(before.targetBlocks, 0); assert.equal(before.targetEvents, 0);
    writeFileSync(join(directory, 'observation-gate-target.json'),
      JSON.stringify({ number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase() }), { flag: 'wx', mode: 0o600 });
    const preload = pathToFileURL(fileURLToPath(new URL('./fixtures/observation-commit-gate.js', import.meta.url))).href;
    const interrupted = startIndexer(common, child => children.push(child), preload);
    const checkpointPath = join(directory, 'observation-gate-checkpoint.json');
    const deadline = performance.now() + 20000;
    while (!existsSync(checkpointPath)) {
      if (t.signal.aborted || interrupted.closed || interrupted.child.exitCode !== null || interrupted.child.signalCode !== null ||
        performance.now() >= deadline) throw new Error('Actual observer CLI did not reach its pre-COMMIT boundary');
      await new Promise(done => setTimeout(done, 25));
    }
    const markerStat = lstatSync(checkpointPath);
    assert.ok(markerStat.isFile() && !markerStat.isSymbolicLink() && markerStat.size < 16384);
    const witness = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    const expectedEvents = payments.map((payment, index) => ({ blockNumber: receipt!.blockNumber,
      blockHash: receipt!.blockHash.toLowerCase(), transactionHash: receipt!.hash.toLowerCase(),
      transactionIndex: receipt!.index, logIndex: logs[index].index, paymentId: payment.paymentId,
      payer: payment.payer.toLowerCase(), payee: payment.payee.toLowerCase(), token: payment.token.toLowerCase(),
      amount: payment.amount, nonce: payment.nonce }));
    const parentBlock = await rpc(chain.provider.getBlock(receipt.blockNumber - 1)); assert.ok(parentBlock?.hash);
    assert.deepEqual(witness, { pid: interrupted.child.pid, boundary: 'before-observation-commit', transactionOpen: true,
      checkpoint: { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase() },
      block: { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase(), parentHash: parentBlock.hash.toLowerCase(), eventCount: 2 },
      counts: { blocks: receipt.blockNumber + 1, events: 2, targetEvents: 2 }, events: expectedEvents });
    assert.equal(interrupted.closed, false); verifyOutput(interrupted);
    assert.equal(interrupted.output.stdout, '', 'A parked append must not report success before COMMIT');
    assert.deepEqual(captureCommitted(), before, 'A fresh committed reader must see no partial block/events/checkpoint');
    assert.ok(databaseSnapshot(financial.db) === financialBefore, 'The parked actual CLI must preserve all private financial rows and schema');
    await verifyChainState();
    // This is the injected fault; stopChild in finally remains cleanup only.
    assert.equal(interrupted.child.kill('SIGKILL'), true);
    const faultExit = await within(interrupted.exit, 6000, 'Faulted actual observer close');
    assert.equal(faultExit.signal, 'SIGKILL'); assert.equal(interrupted.closed, true); verifyOutput(interrupted);
    assert.deepEqual(captureCommitted(), before, 'A new read-only reopen must prove exact rollback before normal restart');
    const recovered = await run();
    assert.ok(recovered.handle.child.pid !== interrupted.child.pid, 'Recovery must use a new actual CLI process');
    assert.equal(recovered.report.fromBlock, receipt.blockNumber); assert.equal(recovered.report.indexedBlocks, 1);
    assert.equal(recovered.report.indexedEvents, 2); assert.equal(recovered.report.nextBlock, receipt.blockNumber + 1);
    assert.deepEqual(recovered.report.checkpoint, { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase() });
    observed = new EventObservationStore(observationPath, context);
    const events = observed.eventsForBlock(receipt.blockNumber);
    assert.deepEqual(events, expectedEvents.map((event, index) => ({ ...event,
      topics: logs[index].topics.map((item: string) => item.toLowerCase()), data: logs[index].data.toLowerCase() })));
    assert.equal(new Set(events.map(event => event.transactionHash)).size, 1);
    assert.equal(new Set(events.map(event => event.logIndex)).size, 2);
    assert.equal(observed.db.prepare('SELECT COUNT(*) AS n FROM observed_events').get()!.n, 2);
    const retained = databaseSnapshot(observed.db); observed.close(); observed = undefined;
    const repeated = await run();
    assert.equal(repeated.report.indexedBlocks, 0); assert.equal(repeated.report.indexedEvents, 0);
    assert.equal(repeated.report.fromBlock, receipt.blockNumber + 1);
    assert.deepEqual(repeated.report.checkpoint, recovered.report.checkpoint);
    assert.ok(captureCommitted().snapshot === retained, 'A caught-up normal restart must retain the full recovered projection');
    assert.equal(new Set(children.map(child => child.child.pid)).size, 4);
    assert.ok(children.every(child => child.closed), 'All four actual CLI lifetimes must close before completion');
    assert.ok(databaseSnapshot(financial.db) === financialBefore, 'Indexing must not reconcile or alter the nonempty private financial ledger');
    assert.equal(financial.db.prepare('SELECT total_changes() AS n').get()!.n, financialChanges);
    assert.equal(financial.get(accepted.row.id)!.status, 'queued');
    assert.equal(financial.list().length, 1); assert.equal(financial.journals().length, 0); assert.equal(financial.events().length, 1);
    await verifyChainState();
    t.diagnostic(JSON.stringify({ boundary: 'before-observation-commit', actualCliLifetimes: children.length,
      forcedCrashCount: 1, faultExitSignal: faultExit.signal, writerOpenTransaction: true,
      writerTargetEvents: 2, committedReaderTargetBlocks: 0, committedReaderTargetEvents: 0,
      exactRollbackBeforeNormalRestart: true, resumedFromOriginalNextBlock: true,
      recoveredEvents: 2, repeatedAddedEvents: 0, sharedTransactionHash: true, distinctLogPositions: true,
      retainedFinancialQueuedRecords: 1, financialProjectionUnchanged: true, parentTotalChangesUnchanged: true,
      indexerNativeNonceUnchanged: true }));
    completed = true;
  } finally {
    cleaning = true; const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => stopChild(child));
    await cleanup(() => within(Promise.all(children.map(child => child.exit)), 6000, 'Every indexer child close'));
    await cleanup(() => observed?.close()); await cleanup(() => financial?.close());
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 8000, 'Development-chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Development-chain close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 8000, 'Direct request cleanup'));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => child.closed), 'Observation files require every child to have closed');
      const absolute = realpathSync(directory!);
      assert.equal(dirname(absolute), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot); assert.ok(basename(absolute).startsWith(scratchPrefix));
      rmSync(absolute, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Event indexer native cleanup failed');
  }
});

test('the actual event indexer CLI retains a bounded historical prefix through a later log outage and resumes without duplicates', {
  timeout: 180000
}, async t => {
  const children: ChildHandle[] = [], requests = new Set<Promise<unknown>>();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>> | undefined;
  let proxyStartup: Promise<Awaited<ReturnType<typeof rpcProxy>> | undefined> | undefined;
  let financial: Store | undefined, observed: EventObservationStore | undefined;
  let directory: string | undefined, cleaning = false, completed = false;
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 10000, 'Direct historical-chain request'); }
  try {
    compile(); const artifact = compileBatchSettler();
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    chain = await within(startup, 45000, 'Historical development-chain startup');
    assert.ok(chain, 'The historical chain must start before cleanup');
    mkdirSync(workRoot, { recursive: true });
    directory = mkdtempSync(join(workRoot, scratchPrefix));
    const runtimeTemp = join(directory, 'runtime-tmp'); mkdirSync(runtimeTemp);
    const observationPath = join(directory, 'observations.sqlite'), financialPath = join(directory, 'financial.sqlite');
    financial = new Store(financialPath);
    const routerAddress = await rpc(chain.router.getAddress()) as string;
    const genesis = await rpc(chain.provider.getBlock(0)); assert.ok(genesis?.hash);
    const context = { chainId: 31337, genesisHash: genesis.hash, router: routerAddress, startBlock: 0, confirmations: 2 };
    const batch: any = await rpc(new ContractFactory(artifact.abi, artifact.bytecode, chain.admin).deploy());
    await rpc(batch.waitForDeployment());
    const grant = await rpc(chain.router.grantRole(await rpc(chain.router.SETTLER_ROLE()), await rpc(batch.getAddress()))) as ContractTransactionResponse;
    await rpc(grant.wait());
    const latest = await rpc(chain.provider.getBlock('latest')); assert.ok(latest);
    const payerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const payeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const signingDomain = domain(31337, routerAddress);
    const payments: Payment[] = [1, 2, 3, 4].map((amount, index) => ({
      paymentId: id('indexer-history-outage-' + index), payer: chain!.payer.address, payee: chain!.payee.address,
      token: String(chain!.token.target), amount: String(amount * 1000000), nonce: String(index),
      deadline: String(latest.timestamp + 3600)
    }));
    const signatures = await Promise.all(payments.map(payment =>
      chain!.payer.signTypedData(signingDomain, paymentTypes, payment)));
    const accepted = financial.accept(payments[0], digest(payments[0], signingDomain), signatures[0]);
    const financialBefore = databaseSnapshot(financial.db);
    const financialChanges = financial.db.prepare('SELECT total_changes() AS n').get()!.n;
    let mined = 0;
    const miningDeadline = performance.now() + 90000;
    async function mineTo(target: number) {
      const initial = await rpc(chain!.provider.getBlockNumber());
      assert.ok(initial <= target, 'Historical setup cannot rewind the eager chain');
      for (let number = initial; number < target; number++) {
        if (t.signal.aborted || performance.now() >= miningDeadline || mined >= 200)
          throw new Error('Historical mining exceeded its test bound');
        await rpc(chain!.provider.send('evm_mine', [])); mined++;
      }
      assert.equal(await rpc(chain!.provider.getBlockNumber()), target);
    }
    await mineTo(62);
    const firstTx = await rpc(batch.connect(chain.relayer).settleBatch(routerAddress, payments.slice(0, 2), signatures.slice(0, 2))) as ContractTransactionResponse;
    const firstReceipt = await rpc(firstTx.wait()); assert.ok(firstReceipt?.status === 1);
    assert.equal(firstReceipt.blockNumber, 63);
    await mineTo(99);
    const secondTx = await rpc(batch.connect(chain.relayer).settleBatch(routerAddress, payments.slice(2), signatures.slice(2))) as ContractTransactionResponse;
    const secondReceipt = await rpc(secondTx.wait()); assert.ok(secondReceipt?.status === 1);
    assert.equal(secondReceipt.blockNumber, 100);
    await mineTo(140);
    const nativeNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    async function verifyIndependentState() {
      assert.equal(await rpc(chain!.provider.getBlockNumber()), 140, 'The observation chain must stay stationary');
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payer.address)), payerBalance - 10000000n);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payee.address)), payeeBalance + 10000000n);
      assert.equal(await rpc(chain!.router.nonces(chain!.payer.address)), 4n);
      assert.deepEqual(await Promise.all([chain!.admin, chain!.relayer, chain!.payer].map(wallet =>
        rpc(chain!.provider.getTransactionCount(wallet.address, 'latest')))), nativeNonces,
      'Historical observation must consume no additional mined native nonce');
      assert.ok(databaseSnapshot(financial!.db) === financialBefore,
        'Historical observation must preserve every private financial row and schema field');
      assert.equal(financial!.db.prepare('SELECT total_changes() AS n').get()!.n, financialChanges);
      assert.equal(financial!.get(accepted.row.id)!.status, 'queued');
      assert.equal(financial!.list().length, 1); assert.equal(financial!.journals().length, 0);
      assert.equal(financial!.events().length, 1);
    }
    await verifyIndependentState();
    proxyStartup = rpcProxy(chain.provider._getConnection().url).then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      proxy = started; return started;
    });
    void proxyStartup.catch(() => {});
    const startedProxy = await within(proxyStartup, 8000, 'Historical RPC proxy startup');
    assert.ok(startedProxy, 'The historical RPC proxy must start before cleanup');
    const relay: Awaited<ReturnType<typeof rpcProxy>> = startedProxy; proxy = relay;
    const common = { RPC_URL: relay.url, CHAIN_ID: '31337', ROUTER_ADDRESS: routerAddress,
      INDEXER_DB_PATH: observationPath, INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64',
      RPC_TIMEOUT_MS: '5000', DB_PATH: financialPath, TEMP: runtimeTemp, TMP: runtimeTemp, TMPDIR: runtimeTemp };
    async function run(expectedCode = 0) {
      const handle = startIndexer(common, child => children.push(child));
      const exit = await within(handle.exit, 35000, 'Historical one-pass event indexer');
      assert.equal(exit.code, expectedCode); assert.equal(exit.signal, null); assert.equal(handle.closed, true);
      assert.equal(handle.output.spawnFailed, false); assert.equal(handle.output.overflow, false);
      for (const marker of ['unused-indexer-signer-sentinel', 'unused-indexer-api-sentinel',
        'Injected upstream outage', relay.url])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker),
          'Historical CLI output must not expose credentials or upstream diagnostics');
      return handle;
    }
    function report(handle: ChildHandle) {
      const lines = handle.output.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, 'Successful historical indexing must emit one public report');
      const value = JSON.parse(lines[0]) as { result: string; fromBlock: number; nextBlock: number;
        indexedBlocks: number; indexedEvents: number; confirmedHead: number; checkpoint: { number: number; hash: string } };
      assert.equal(value.result, 'indexed'); assert.equal(value.confirmedHead, 139); return value;
    }
    function captureCommitted() {
      const reader = new DatabaseSync(observationPath, { readOnly: true });
      try {
        reader.exec('BEGIN');
        const checkpoint = reader.prepare('SELECT number,hash FROM observation_checkpoint WHERE singleton=1').get()!;
        const result = { snapshot: databaseSnapshot(reader),
          checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
          blocks: reader.prepare('SELECT number,hash,parent_hash,event_count FROM observed_blocks ORDER BY number').all(),
          events: reader.prepare('SELECT * FROM observed_events ORDER BY block_number,log_index').all(),
          context: reader.prepare('SELECT * FROM observation_context').all() };
        reader.exec('COMMIT'); return result;
      } catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    function queriedHeights(from: number) {
      return relay.calls.slice(from).filter(call => call.method === 'eth_getLogs').map(call => {
        const filter = call.params?.[0] as { fromBlock: unknown; toBlock: unknown; address: unknown; topics: unknown };
        assert.ok(filter && typeof filter.fromBlock === 'string' && /^0x[0-9a-f]+$/.test(filter.fromBlock));
        assert.equal(filter.toBlock, filter.fromBlock, 'Historical queries must remain one block at a time');
        assert.ok(typeof filter.address === 'string' && filter.address.toLowerCase() === routerAddress.toLowerCase());
        return Number(BigInt(filter.fromBlock));
      });
    }
    const first = report(await run());
    assert.equal(first.fromBlock, 0); assert.equal(first.nextBlock, 64);
    assert.equal(first.indexedBlocks, 64); assert.equal(first.indexedEvents, 2);
    assert.equal(first.checkpoint.number, 63);
    assert.deepEqual(queriedHeights(0), Array.from({ length: 64 }, (_, index) => index));
    const prefix = captureCommitted();
    assert.equal(prefix.blocks.length, 64); assert.equal(prefix.events.length, 2);
    assert.deepEqual(prefix.checkpoint, first.checkpoint);
    let forwarded = 0;
    relay.afterForward('eth_getLogs', () => {
      forwarded++;
      if (forwarded === 36) relay.fail('eth_getLogs', 'http-503');
    });
    const outageStart = relay.calls.length;
    const failed = await run(1);
    assert.equal(failed.output.stdout, '', 'A failed bounded pass must not report overall success');
    const diagnostics = failed.output.stderr.split(/\r?\n/).filter(line => line.startsWith('Event indexing stopped:'));
    assert.deepEqual(diagnostics, ['Event indexing stopped: canonical chain evidence is unavailable']);
    assert.equal(forwarded, 36);
    assert.deepEqual(queriedHeights(outageStart), Array.from({ length: 37 }, (_, index) => index + 64),
      'The first outage must follow successful queries 64..99 and stop at 100 without querying 101');
    const held = captureCommitted();
    assert.equal(held.blocks.length, 100); assert.equal(held.events.length, 2);
    assert.deepEqual(held.blocks.map(block => block.number), Array.from({ length: 100 }, (_, index) => index));
    assert.deepEqual(held.blocks.slice(0, 64), prefix.blocks, 'The first bounded block prefix must survive the later outage');
    assert.deepEqual(held.events, prefix.events, 'The first genuine event bytes must survive the later outage');
    assert.deepEqual(held.context, prefix.context);
    assert.ok(held.blocks.slice(64).every(block => block.event_count === 0));
    assert.equal(held.blocks.some(block => block.number === 100), false);
    const block99 = await rpc(chain.provider.getBlock(99)); assert.ok(block99?.hash);
    assert.deepEqual(held.checkpoint, { number: 99, hash: block99.hash.toLowerCase() });
    await verifyIndependentState();
    relay.heal();
    const recoveryStart = relay.calls.length;
    const recovered = report(await run());
    assert.equal(recovered.fromBlock, 100); assert.equal(recovered.nextBlock, 140);
    assert.equal(recovered.indexedBlocks, 40); assert.equal(recovered.indexedEvents, 2);
    assert.deepEqual(queriedHeights(recoveryStart), Array.from({ length: 40 }, (_, index) => index + 100));
    const finalBlock = await rpc(chain.provider.getBlock(139)); assert.ok(finalBlock?.hash);
    assert.deepEqual(recovered.checkpoint, { number: 139, hash: finalBlock.hash.toLowerCase() });
    const topic = chain.router.interface.getEvent('PaymentSettled').topicHash as string;
    const expectedEvents = [firstReceipt, secondReceipt].flatMap((receipt, batchIndex) => {
      const logs = receipt.logs.filter((log: { address: string; topics: readonly string[] }) =>
        log.address.toLowerCase() === routerAddress.toLowerCase() && log.topics[0] === topic);
      assert.equal(logs.length, 2);
      return logs.map((log, eventIndex) => {
        const payment = payments[batchIndex * 2 + eventIndex];
        return { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash.toLowerCase(),
          transactionHash: receipt.hash.toLowerCase(), transactionIndex: receipt.index, logIndex: log.index,
          paymentId: payment.paymentId, payer: payment.payer.toLowerCase(), payee: payment.payee.toLowerCase(),
          token: payment.token.toLowerCase(), amount: payment.amount, nonce: payment.nonce,
          topics: log.topics.map((item: string) => item.toLowerCase()), data: log.data.toLowerCase() };
      });
    });
    observed = new EventObservationStore(observationPath, context);
    assert.deepEqual([...observed.eventsForBlock(63), ...observed.eventsForBlock(100)], expectedEvents);
    assert.equal(observed.db.prepare('SELECT COUNT(*) AS n FROM observed_events').get()!.n, 4);
    assert.equal(new Set(expectedEvents.map(event => event.transactionHash)).size, 2);
    for (const height of [63, 100]) {
      const blockEvents: ReturnType<EventObservationStore['eventsForBlock']> = observed.eventsForBlock(height);
      assert.equal(new Set(blockEvents.map(event => event.transactionHash)).size, 1);
      assert.equal(new Set(blockEvents.map(event => event.logIndex)).size, 2);
    }
    observed.close(); observed = undefined;
    const retained = captureCommitted();
    assert.equal(retained.blocks.length, 140); assert.equal(retained.events.length, 4);
    assert.deepEqual(retained.blocks.slice(0, 100), held.blocks, 'Recovery must retain every committed pre-outage block');
    assert.deepEqual(retained.events.slice(0, 2), held.events, 'Recovery must retain the original event bytes');
    const repeatStart = relay.calls.length;
    const repeated = report(await run());
    assert.equal(repeated.fromBlock, 140); assert.equal(repeated.nextBlock, 140);
    assert.equal(repeated.indexedBlocks, 0); assert.equal(repeated.indexedEvents, 0);
    assert.deepEqual(repeated.checkpoint, recovered.checkpoint);
    assert.deepEqual(queriedHeights(repeatStart), []);
    assert.ok(captureCommitted().snapshot === retained.snapshot,
      'Caught-up history must retain the complete logical observation projection');
    assert.equal(new Set(children.map(child => child.child.pid)).size, 4);
    assert.ok(children.every(child => child.closed), 'All historical observer lifetimes must close');
    await verifyIndependentState();
    t.diagnostic(JSON.stringify({ actualCliLifetimes: children.length, confirmedHead: 139,
      firstPassBlocks: 64, firstPassEvents: 2, firstCheckpoint: 63, successfulQueriesBeforeOutage: forwarded,
      failedLogHeight: 100, retainedBlocksAfterOutage: 100, retainedEventsAfterOutage: 2,
      retainedCheckpointAfterOutage: 99, resumedFromBlock: 100, recoveryBlocks: 40,
      recoveredNewEvents: 2, finalObservationBlocks: 140, finalObservationEvents: 4, finalCheckpoint: 139,
      repeatedAddedBlocks: 0, repeatedAddedEvents: 0, originalPrefixRetained: true,
      genuineBatchTransactions: 2, sameTransactionPairs: true, distinctLogPositions: true,
      retainedFinancialQueuedRecords: 1, financialProjectionUnchanged: true, parentTotalChangesUnchanged: true,
      indexerNativeNonceUnchanged: true }));
    completed = true;
  } finally {
    cleaning = true; const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => stopChild(child));
    await cleanup(() => within(Promise.all(children.map(child => child.exit)), 6000, 'Every historical indexer child close'));
    await cleanup(() => observed?.close()); await cleanup(() => financial?.close());
    await cleanup(() => within<unknown>(proxyStartup ?? Promise.resolve(), 8000, 'Historical RPC proxy startup cleanup'));
    await cleanup(() => within(proxy?.close() ?? Promise.resolve(), 8000, 'Historical RPC proxy close'));
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 8000, 'Historical development-chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Historical development-chain close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 8000, 'Historical direct request cleanup'));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => child.closed), 'Historical files require every child to have closed');
      const absolute = realpathSync(directory!);
      assert.equal(dirname(absolute), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot); assert.ok(basename(absolute).startsWith(scratchPrefix));
      rmSync(absolute, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Historical event indexer native cleanup failed');
  }
});

test('the actual event indexer CLI refuses duplicate HTTP log evidence before its block commit and resumes once after healing', {
  timeout: 180000
}, async t => {
  const children: ChildHandle[] = [], requests = new Set<Promise<unknown>>();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let financial: Store | undefined, relay: Server | undefined;
  let formatted: ReturnType<typeof createRpcProvider> | undefined;
  let directory: string | undefined, cleaning = false, completed = false, fixtureFailed = false;
  const calls: { method: string; params?: unknown[] }[] = [];
  const canary = 'PRIVATE_DUPLICATE_LOG_FIXTURE_CANARY';
  let poison = true, alteredReplies = 0;
  const poisonedStatuses: number[] = [];
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 10000, 'Duplicate-evidence development-chain request'); }
  try {
    compile(); const artifact = compileBatchSettler();
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    chain = await within(startup, 45000, 'Duplicate-evidence development-chain startup');
    assert.ok(chain, 'The duplicate-evidence chain must start before cleanup');
    mkdirSync(workRoot, { recursive: true }); directory = mkdtempSync(join(workRoot, scratchPrefix));
    const runtimeTemp = join(directory, 'runtime-tmp'); mkdirSync(runtimeTemp);
    const observationPath = join(directory, 'observations.sqlite'), financialPath = join(directory, 'financial.sqlite');
    const routerAddress = await rpc(chain.router.getAddress()) as string;
    const genesis = await rpc(chain.provider.getBlock(0)); assert.ok(genesis?.hash);
    const batch: any = await rpc(new ContractFactory(artifact.abi, artifact.bytecode, chain.admin).deploy());
    await rpc(batch.waitForDeployment());
    const grant = await rpc(chain.router.grantRole(await rpc(chain.router.SETTLER_ROLE()), await rpc(batch.getAddress()))) as ContractTransactionResponse;
    await rpc(grant.wait());
    const latest = await rpc(chain.provider.getBlock('latest')); assert.ok(latest);
    const signingDomain = domain(31337, routerAddress);
    const payments: Payment[] = [1, 2].map((amount, index) => ({
      paymentId: id('indexer-duplicate-evidence-' + index), payer: chain!.payer.address, payee: chain!.payee.address,
      token: String(chain!.token.target), amount: String(amount * 1000000), nonce: String(index),
      deadline: String(latest.timestamp + 3600)
    }));
    const signatures = await Promise.all(payments.map(payment =>
      chain!.payer.signTypedData(signingDomain, paymentTypes, payment)));
    financial = new Store(financialPath);
    bindDatabaseContext(financial.db, { chainId: 31337, genesisHash: genesis.hash,
      router: routerAddress, relayer: chain.relayer.address });
    const accepted = financial.accept(payments[0], digest(payments[0], signingDomain), signatures[0]);
    assert.equal(accepted.row.status, 'queued'); assert.equal(financial.events().length, 1);
    function financialSnapshot() {
      const reader = new DatabaseSync(financialPath, { readOnly: true });
      try { reader.exec('BEGIN'); const result = databaseSnapshot(reader); reader.exec('COMMIT'); return result; }
      catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    const financialBefore = financialSnapshot();
    const financialChanges = financial.db.prepare('SELECT total_changes() AS n').get()!.n;
    const payerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const payeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const tx = await rpc(batch.connect(chain.relayer).settleBatch(routerAddress, payments, signatures)) as ContractTransactionResponse;
    const receipt = await rpc(tx.wait()); assert.ok(receipt?.status === 1);
    const target = receipt.blockNumber, topic = chain.router.interface.getEvent('PaymentSettled').topicHash as string;
    const logs = receipt.logs.filter((log: { address: string; topics: readonly string[] }) =>
      log.address.toLowerCase() === routerAddress.toLowerCase() && log.topics[0] === topic);
    assert.equal(logs.length, 2); assert.ok(target > 0 && target < 64);
    assert.equal(new Set(logs.map(log => log.index)).size, 2);
    await rpc(chain.provider.send('evm_mine', []));
    assert.equal(await rpc(chain.provider.getBlockNumber()), target + 1);
    const nativeNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    const upstream = chain.provider._getConnection().url, targetQuantity = '0x' + target.toString(16);
    relay = createServer((req, res) => {
      const operation = (async () => {
        try {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
          const body = Buffer.concat(chunks).toString('utf8'), payload = JSON.parse(body);
          const entries: { id: unknown; method: string; params?: any[] }[] = Array.isArray(payload) ? payload : [payload];
          calls.push(...entries);
          const response = await fetch(upstream, { method: 'POST', body,
            headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000) });
          assert.equal(response.status, 200, 'The duplicate fixture needs a genuine HTTP 200 reply');
          const value = await response.json() as any, replies = Array.isArray(value) ? value : [value];
          for (const reply of replies) {
            const call = entries.find(entry => entry.id === reply.id && entry.method === 'eth_getLogs');
            const filter = call?.params?.[0];
            if (!poison || filter?.fromBlock !== targetQuantity || filter.toBlock !== targetQuantity) continue;
            assert.equal(String(filter.address).toLowerCase(), routerAddress.toLowerCase());
            assert.deepEqual(filter.topics, [topic.toLowerCase()]);
            assert.ok(Array.isArray(reply.result) && reply.result.length === 2,
              'The poisoned response must start with exactly two genuine settlements');
            assert.deepEqual(reply.result.map((log: { logIndex: string }) => Number(BigInt(log.logIndex))), logs.map(log => log.index));
            // Keep every genuine event byte and position. The unknown marker is
            // discarded by formatting and must never appear in CLI diagnostics.
            reply.result.push({ ...reply.result[0], fixtureCanary: canary });
            alteredReplies++; poisonedStatuses.push(response.status);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value));
        } catch {
          if (!cleaning) fixtureFailed = true;
          if (!res.destroyed) { res.writeHead(502); res.end('Duplicate log fixture failed'); }
        }
      })();
      track(operation);
    });
    const listening = new Promise<void>((done, fail) => {
      relay!.once('error', fail); relay!.listen(0, '127.0.0.1', done);
    });
    await within(listening, 8000, 'Duplicate-evidence relay readiness');
    const relayUrl = 'http://127.0.0.1:' + (relay.address() as { port: number }).port;
    formatted = createRpcProvider(relayUrl, 5000);
    const formattedLogs = await rpc(formatted.getLogs({ address: routerAddress, topics: [topic], fromBlock: target, toBlock: target }));
    assert.equal(formattedLogs.length, 3, 'The duplicate must survive ethers formatting instead of being silently deduplicated');
    assert.deepEqual(formattedLogs.map(log => log.index), [logs[0].index, logs[1].index, logs[0].index]);
    assert.deepEqual(formattedLogs.map(log => log.data), [logs[0].data, logs[1].data, logs[0].data]);
    formatted.destroy(); formatted = undefined;
    assert.equal(alteredReplies, 1); assert.equal(fixtureFailed, false);
    const common = { RPC_URL: relayUrl, CHAIN_ID: '31337', ROUTER_ADDRESS: routerAddress,
      INDEXER_DB_PATH: observationPath, INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64',
      RPC_TIMEOUT_MS: '5000', DB_PATH: financialPath, TEMP: runtimeTemp, TMP: runtimeTemp, TMPDIR: runtimeTemp };
    async function run(expectedCode = 0) {
      const handle = startIndexer(common, child => children.push(child));
      const exit = await within(handle.exit, 35000, 'Duplicate-evidence one-pass event indexer');
      assert.equal(exit.code, expectedCode); assert.equal(exit.signal, null); assert.equal(handle.closed, true);
      assert.equal(handle.output.spawnFailed, false); assert.equal(handle.output.overflow, false);
      for (const marker of [canary, relayUrl, 'Duplicate log fixture failed',
        'unused-indexer-signer-sentinel', 'unused-indexer-api-sentinel'])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker),
          'Duplicate-evidence CLI diagnostics must omit private configuration and raw upstream fields');
      assert.equal(fixtureFailed, false, 'The relay must not substitute a fixture failure for the duplicate evidence');
      return handle;
    }
    function queriedHeights(from: number) {
      return calls.slice(from).filter(call => call.method === 'eth_getLogs').map(call => {
        const filter = call.params?.[0] as { fromBlock: string; toBlock: string; address: string; topics: string[] };
        assert.ok(filter && /^0x[0-9a-f]+$/.test(filter.fromBlock));
        assert.equal(filter.toBlock, filter.fromBlock); assert.equal(filter.address.toLowerCase(), routerAddress.toLowerCase());
        assert.deepEqual(filter.topics, [topic.toLowerCase()]); return Number(BigInt(filter.fromBlock));
      });
    }
    function captureCommitted() {
      const reader = new DatabaseSync(observationPath, { readOnly: true });
      try {
        reader.exec('BEGIN'); const checkpoint = reader.prepare('SELECT number,hash FROM observation_checkpoint WHERE singleton=1').get()!;
        const result = { snapshot: databaseSnapshot(reader), checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
          blocks: reader.prepare('SELECT number,hash,parent_hash,event_count FROM observed_blocks ORDER BY number').all(),
          events: reader.prepare('SELECT * FROM observed_events ORDER BY block_number,log_index').all(),
          context: reader.prepare('SELECT * FROM observation_context').all() };
        reader.exec('COMMIT'); return result;
      } catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    async function verifyIndependentState() {
      assert.ok(financialSnapshot() === financialBefore, 'Observation must retain every private financial row, context and schema');
      assert.equal(financial!.db.prepare('SELECT total_changes() AS n').get()!.n, financialChanges);
      assert.equal(financial!.get(accepted.row.id)!.status, 'queued');
      assert.equal(financial!.list().length, 1); assert.equal(financial!.journals().length, 0); assert.equal(financial!.events().length, 1);
      assert.equal(await rpc(chain!.provider.getBlockNumber()), target + 1);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payer.address)), payerBalance - 3000000n);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payee.address)), payeeBalance + 3000000n);
      assert.equal(await rpc(chain!.router.nonces(chain!.payer.address)), 2n);
      assert.deepEqual(await Promise.all([chain!.admin, chain!.relayer, chain!.payer].map(wallet =>
        rpc(chain!.provider.getTransactionCount(wallet.address, 'latest')))), nativeNonces,
      'Observation must consume no additional mined native nonce');
    }
    const failedStart = calls.length, failed = await run(1);
    assert.ok(failed.output.stdout.length === 0, 'A refused pass must not report overall success');
    assert.deepEqual(failed.output.stderr.split(/\r?\n/).filter(line => line.startsWith('Event indexing stopped:')),
      ['Event indexing stopped: invalid settlement or canonical block evidence']);
    assert.equal(alteredReplies, 2); assert.deepEqual(poisonedStatuses, [200, 200]);
    assert.deepEqual(queriedHeights(failedStart), Array.from({ length: target + 1 }, (_, index) => index));
    const held = captureCommitted(), previous = await rpc(chain.provider.getBlock(target - 1)); assert.ok(previous?.hash);
    assert.equal(held.blocks.length, target); assert.equal(held.events.length, 0);
    assert.deepEqual(held.blocks.map(block => block.number), Array.from({ length: target }, (_, index) => index));
    assert.ok(held.blocks.every(block => block.event_count === 0));
    assert.equal(held.blocks.some(block => block.number === target), false);
    assert.deepEqual(held.checkpoint, { number: target - 1, hash: previous.hash.toLowerCase() });
    await verifyIndependentState();
    poison = false;
    function report(handle: ChildHandle) {
      const lines = handle.output.stdout.trim().split(/\r?\n/); assert.equal(lines.length, 1);
      const value = JSON.parse(lines[0]) as { result: string; fromBlock: number; nextBlock: number;
        indexedBlocks: number; indexedEvents: number; confirmedHead: number; checkpoint: { number: number; hash: string } };
      assert.equal(value.result, 'indexed'); assert.equal(value.confirmedHead, target); return value;
    }
    const recoveryStart = calls.length, recovered = report(await run());
    assert.equal(recovered.fromBlock, target); assert.equal(recovered.nextBlock, target + 1);
    assert.equal(recovered.indexedBlocks, 1); assert.equal(recovered.indexedEvents, 2);
    assert.deepEqual(recovered.checkpoint, { number: target, hash: receipt.blockHash.toLowerCase() });
    assert.deepEqual(queriedHeights(recoveryStart), [target]); assert.equal(alteredReplies, 2);
    const retained = captureCommitted();
    assert.equal(retained.blocks.length, target + 1); assert.equal(retained.events.length, 2);
    assert.deepEqual(retained.checkpoint, recovered.checkpoint);
    assert.equal(retained.blocks[target].hash, receipt.blockHash.toLowerCase());
    assert.equal(retained.blocks[target].event_count, 2);
    assert.deepEqual(retained.blocks.slice(0, target), held.blocks); assert.deepEqual(retained.context, held.context);
    const expectedEvents = logs.map((log, index) => ({ block_number: target, block_hash: receipt.blockHash.toLowerCase(),
      transaction_hash: receipt.hash.toLowerCase(), transaction_index: receipt.index, log_index: log.index,
      payment_id: payments[index].paymentId, payer: payments[index].payer.toLowerCase(), payee: payments[index].payee.toLowerCase(),
      token: payments[index].token.toLowerCase(), amount: payments[index].amount, nonce: payments[index].nonce,
      topics: log.topics.map(item => item.toLowerCase()), data: log.data.toLowerCase() }));
    assert.deepEqual(retained.events.map(event => ({ ...event, topics: JSON.parse(String(event.topics)) })), expectedEvents);
    assert.equal(new Set(retained.events.map(event => event.transaction_hash)).size, 1);
    assert.equal(new Set(retained.events.map(event => event.log_index)).size, 2);
    await verifyIndependentState();
    const repeatStart = calls.length, repeated = report(await run());
    assert.equal(repeated.fromBlock, target + 1); assert.equal(repeated.nextBlock, target + 1);
    assert.equal(repeated.indexedBlocks, 0); assert.equal(repeated.indexedEvents, 0);
    assert.deepEqual(repeated.checkpoint, recovered.checkpoint); assert.deepEqual(queriedHeights(repeatStart), []);
    assert.ok(captureCommitted().snapshot === retained.snapshot, 'A caught-up repeat must retain the exact logical observation projection');
    assert.equal(new Set(children.map(child => child.child.pid)).size, 3);
    assert.ok(children.every(child => child.closed));
    assert.equal(calls.some(call => call.method === 'eth_sendRawTransaction' || call.method === 'eth_sendTransaction'), false);
    await verifyIndependentState();
    t.diagnostic(JSON.stringify({ actualCliLifetimes: children.length, genuineSettlements: 2,
      targetBlock: target, rawPoisonedHttpStatuses: poisonedStatuses, alteredReplies, formattedDuplicateLogs: formattedLogs.length,
      refusedCheckpoint: target - 1, retainedPrefixBlocks: held.blocks.length, refusedTargetBlocks: 0, refusedTargetEvents: 0,
      resumedFromBlock: recovered.fromBlock, recoveredBlocks: recovered.indexedBlocks, recoveredEvents: recovered.indexedEvents,
      repeatedAddedBlocks: 0, repeatedAddedEvents: 0, sharedTransactionHash: true, distinctLogPositions: true,
      retainedFinancialQueuedRecords: 1, financialProjectionUnchanged: true, parentTotalChangesUnchanged: true,
      indexerNativeNonceUnchanged: true }));
    completed = true;
  } finally {
    cleaning = true; const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => stopChild(child));
    await cleanup(() => within(Promise.all(children.map(child => child.exit)), 6000, 'Every duplicate-evidence child close'));
    await cleanup(() => formatted?.destroy()); await cleanup(() => financial?.close());
    await cleanup(() => { relay?.closeAllConnections(); return relay?.listening
      ? within(new Promise<void>((done, fail) => relay!.close(error => error ? fail(error) : done())), 8000, 'Duplicate relay close')
      : Promise.resolve(); });
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 8000, 'Duplicate chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Duplicate chain close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 8000, 'Duplicate request cleanup'));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => child.closed), 'Duplicate-evidence files require every child to have closed');
      const absolute = realpathSync(directory!);
      assert.equal(dirname(absolute), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot); assert.ok(basename(absolute).startsWith(scratchPrefix));
      rmSync(absolute, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Duplicate-evidence native cleanup failed');
  }
});

test('the actual event indexer CLI refuses a block replaced during its log request and resumes the replacement branch once', {
  timeout: 180000
}, async t => {
  const children: ChildHandle[] = [], requests = new Set<Promise<unknown>>();
  let chain: Awaited<ReturnType<typeof localChain>> | undefined;
  let startup: Promise<Awaited<ReturnType<typeof localChain>> | undefined> | undefined;
  let financial: Store | undefined, relay: Server | undefined;
  let directory: string | undefined, cleaning = false, completed = false, fixtureFailed = false;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(done => { enter = done; });
  const held = new Promise<void>(done => { release = done; });
  let holdLogs = false, heldReplies = 0, released = false;
  const calls: { method: string; params?: unknown[] }[] = [];
  const evidence: { kind: 'header' | 'logs'; hash: string; status: number; afterRelease: boolean }[] = [];
  function track<T>(pending: Promise<T>) {
    requests.add(pending); void pending.finally(() => requests.delete(pending)).catch(() => {}); return pending;
  }
  function rpc<T>(pending: Promise<T>) { return within(track(pending), 10000, 'In-flight indexer reorganization request'); }
  try {
    compile(); const artifact = compileBatchSettler();
    startup = localChain().then(async started => {
      if (cleaning) { await started.close(); return undefined; }
      chain = started; return started;
    });
    void startup.catch(() => {});
    chain = await within(startup, 45000, 'In-flight indexer reorganization chain startup');
    assert.ok(chain);
    mkdirSync(workRoot, { recursive: true }); directory = mkdtempSync(join(workRoot, scratchPrefix));
    const runtimeTemp = join(directory, 'runtime-tmp'); mkdirSync(runtimeTemp);
    const observationPath = join(directory, 'observations.sqlite'), financialPath = join(directory, 'financial.sqlite');
    const routerAddress = await rpc(chain.router.getAddress()) as string;
    const genesis = await rpc(chain.provider.getBlock(0)); assert.ok(genesis?.hash);
    const batch: any = await rpc(new ContractFactory(artifact.abi, artifact.bytecode, chain.admin).deploy());
    await rpc(batch.waitForDeployment());
    const batchAddress = await rpc(batch.getAddress()) as string;
    const grant = await rpc(chain.router.grantRole(await rpc(chain.router.SETTLER_ROLE()), batchAddress)) as ContractTransactionResponse;
    await rpc(grant.wait());
    const latest = await rpc(chain.provider.getBlock('latest')); assert.ok(latest);
    const signingDomain = domain(31337, routerAddress);
    const payments: Payment[] = [1, 2].map((amount, index) => ({
      paymentId: id('indexer-inflight-reorganization-' + index), payer: chain!.payer.address, payee: chain!.payee.address,
      token: String(chain!.token.target), amount: String(amount * 1000000), nonce: String(index),
      deadline: String(latest.timestamp + 3600)
    }));
    const signatures = await Promise.all(payments.map(payment => chain!.payer.signTypedData(signingDomain, paymentTypes, payment)));
    financial = new Store(financialPath);
    bindDatabaseContext(financial.db, { chainId: 31337, genesisHash: genesis.hash, router: routerAddress, relayer: chain.relayer.address });
    const accepted = financial.accept(payments[0], digest(payments[0], signingDomain), signatures[0]);
    function financialSnapshot() {
      const reader = new DatabaseSync(financialPath, { readOnly: true });
      try { reader.exec('BEGIN'); const result = databaseSnapshot(reader); reader.exec('COMMIT'); return result; }
      catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    const financialBefore = financialSnapshot(), financialChanges = financial.db.prepare('SELECT total_changes() AS n').get()!.n;
    const payerBalance = await rpc(chain.token.balanceOf(chain.payer.address)) as bigint;
    const payeeBalance = await rpc(chain.token.balanceOf(chain.payee.address)) as bigint;
    const nativeNonce = await rpc(chain.provider.getTransactionCount(chain.relayer.address, 'latest'));
    const raw = await chain.relayer.signTransaction({ type: 0, chainId: 31337, nonce: nativeNonce,
      to: batchAddress, value: 0n, data: batch.interface.encodeFunctionData('settleBatch', [routerAddress, payments, signatures]),
      gasLimit: 1000000n, gasPrice: 2000000000n });
    const snapshot = await rpc(chain.provider.send('evm_snapshot', []));
    const txHash = await rpc(chain.provider.send('eth_sendRawTransaction', [raw])) as string;
    const oldReceipt = await rpc(chain.provider.getTransactionReceipt(txHash)); assert.ok(oldReceipt?.status === 1);
    const target = oldReceipt.blockNumber, targetQuantity = '0x' + target.toString(16);
    const topic = chain.router.interface.getEvent('PaymentSettled').topicHash as string;
    const settlementLogs = (receipt: NonNullable<typeof oldReceipt>) => receipt.logs.filter(log =>
      log.address.toLowerCase() === routerAddress.toLowerCase() && log.topics[0] === topic);
    const oldLogs = settlementLogs(oldReceipt); assert.equal(oldLogs.length, 2);
    assert.ok(target > 0 && target < 64);
    await rpc(chain.provider.send('evm_mine', []));
    const nativeNonces = await Promise.all([chain.admin, chain.relayer, chain.payer].map(wallet =>
      rpc(chain!.provider.getTransactionCount(wallet.address, 'latest'))));
    const upstream = chain.provider._getConnection().url;
    relay = createServer((req, res) => {
      track((async () => {
        try {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
          const body = Buffer.concat(chunks).toString('utf8'), payload = JSON.parse(body);
          const entries: { id: unknown; method: string; params?: any[] }[] = Array.isArray(payload) ? payload : [payload];
          calls.push(...entries);
          const response = await fetch(upstream, { method: 'POST', body, headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(5000) });
          assert.equal(response.status, 200);
          const bytes = Buffer.from(await response.arrayBuffer()), value = JSON.parse(bytes.toString('utf8'));
          const replies = Array.isArray(value) ? value : [value];
          for (const reply of replies) {
            const call = entries.find(entry => entry.id === reply.id); assert.ok(call);
            if (call.method === 'eth_getBlockByNumber' && call.params?.[0] === targetQuantity) {
              assert.equal(reply.result.number, targetQuantity);
              assert.deepEqual(reply.result.transactions, [txHash]);
              evidence.push({ kind: 'header', hash: reply.result.hash.toLowerCase(), status: response.status, afterRelease: released });
            }
            const filter = call.method === 'eth_getLogs' ? call.params?.[0] : undefined;
            if (!holdLogs || filter?.fromBlock !== targetQuantity) continue;
            assert.equal(filter.toBlock, targetQuantity); assert.equal(String(filter.address).toLowerCase(), routerAddress.toLowerCase());
            assert.deepEqual(filter.topics, [topic.toLowerCase()]);
            assert.equal(reply.result.length, 2);
            assert.deepEqual(reply.result.map((log: any) => ({ hash: log.blockHash, transaction: log.transactionHash,
              index: Number(BigInt(log.logIndex)), topics: log.topics, data: log.data })), oldLogs.map((log): {
                hash: string; transaction: string; index: number; topics: string[]; data: string
              } => ({
              hash: oldReceipt.blockHash, transaction: txHash, index: log.index, topics: [...log.topics], data: log.data })));
            assert.deepEqual(evidence, [{ kind: 'header', hash: oldReceipt.blockHash.toLowerCase(), status: 200, afterRelease: false }]);
            evidence.push({ kind: 'logs', hash: oldReceipt.blockHash.toLowerCase(), status: response.status, afterRelease: false });
            holdLogs = false; heldReplies++; enter();
            await within(held, 12000, 'Held genuine old-branch log response');
          }
          // The original response bytes, including both old-branch logs, are
          // returned unchanged after the parent has replaced the actual block.
          res.writeHead(response.status, { 'Content-Type': 'application/json' }); res.end(bytes);
        } catch {
          if (!cleaning) fixtureFailed = true;
          if (!res.destroyed) { res.writeHead(502); res.end('In-flight reorganization relay failed'); }
        }
      })());
    });
    await within(new Promise<void>((done, fail) => { relay!.once('error', fail); relay!.listen(0, '127.0.0.1', done); }),
      8000, 'In-flight reorganization relay readiness');
    const relayUrl = 'http://127.0.0.1:' + (relay.address() as { port: number }).port;
    const common = { RPC_URL: relayUrl, CHAIN_ID: '31337', ROUTER_ADDRESS: routerAddress, INDEXER_DB_PATH: observationPath,
      INDEX_FROM_BLOCK: '0', INDEX_CONFIRMATIONS: '2', INDEX_MAX_BLOCKS: '64', RPC_TIMEOUT_MS: '15000',
      DB_PATH: financialPath, TEMP: runtimeTemp, TMP: runtimeTemp, TMPDIR: runtimeTemp };
    async function finish(handle: ChildHandle, expectedCode = 0) {
      const exit = await within(handle.exit, 35000, 'In-flight reorganization one-pass CLI');
      assert.equal(exit.code, expectedCode); assert.equal(exit.signal, null); assert.equal(handle.closed, true);
      assert.equal(handle.output.spawnFailed, false); assert.equal(handle.output.overflow, false); assert.equal(fixtureFailed, false);
      for (const marker of [relayUrl, 'In-flight reorganization relay failed',
        'unused-indexer-signer-sentinel', 'unused-indexer-api-sentinel'])
        assert.ok(!(handle.output.stdout + handle.output.stderr).includes(marker));
      return handle;
    }
    function start(maxBlocks = '64') { return startIndexer({ ...common, INDEX_MAX_BLOCKS: maxBlocks }, child => children.push(child)); }
    function report(handle: ChildHandle) {
      const lines = handle.output.stdout.trim().split(/\r?\n/); assert.equal(lines.length, 1);
      const value = JSON.parse(lines[0]); assert.equal(value.result, 'indexed'); assert.equal(value.confirmedHead, target); return value;
    }
    function captureCommitted() {
      const reader = new DatabaseSync(observationPath, { readOnly: true });
      try {
        reader.exec('BEGIN'); const result = { snapshot: databaseSnapshot(reader),
          checkpoint: reader.prepare('SELECT number,hash FROM observation_checkpoint WHERE singleton=1').get()!,
          blocks: reader.prepare('SELECT number,hash,parent_hash,event_count FROM observed_blocks ORDER BY number').all(),
          events: reader.prepare('SELECT * FROM observed_events ORDER BY block_number,log_index').all(),
          context: reader.prepare('SELECT * FROM observation_context').all() };
        reader.exec('COMMIT'); return result;
      } catch (error) { if (reader.isTransaction) reader.exec('ROLLBACK'); throw error; }
      finally { reader.close(); }
    }
    function queriedHeights(from: number) {
      return calls.slice(from).filter(call => call.method === 'eth_getLogs').map(call => {
        const filter = call.params?.[0] as { fromBlock: string; toBlock: string };
        assert.equal(filter.toBlock, filter.fromBlock); return Number(BigInt(filter.fromBlock));
      });
    }
    async function verifyIndependentState() {
      assert.equal(financialSnapshot(), financialBefore);
      assert.equal(financial!.db.prepare('SELECT total_changes() AS n').get()!.n, financialChanges);
      assert.equal(financial!.get(accepted.row.id)!.status, 'queued'); assert.equal(financial!.list().length, 1);
      assert.equal(financial!.journals().length, 0); assert.equal(financial!.events().length, 1);
      assert.equal(await rpc(chain!.provider.getBlockNumber()), target + 1);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payer.address)), payerBalance - 3000000n);
      assert.equal(await rpc(chain!.token.balanceOf(chain!.payee.address)), payeeBalance + 3000000n);
      assert.equal(await rpc(chain!.router.nonces(chain!.payer.address)), 2n);
      assert.deepEqual(await Promise.all([chain!.admin, chain!.relayer, chain!.payer].map(wallet =>
        rpc(chain!.provider.getTransactionCount(wallet.address, 'latest')))), nativeNonces);
    }
    const primed = report(await finish(start(String(target))));
    assert.equal(primed.fromBlock, 0); assert.equal(primed.nextBlock, target);
    assert.equal(primed.indexedBlocks, target); assert.equal(primed.indexedEvents, 0);
    const prefix = captureCommitted(), previous = await rpc(chain.provider.getBlock(target - 1)); assert.ok(previous?.hash);
    assert.deepEqual({ ...prefix.checkpoint }, { number: target - 1, hash: previous.hash.toLowerCase() });
    assert.equal(prefix.blocks.length, target); assert.equal(prefix.events.length, 0);
    assert.deepEqual(prefix.blocks.map(block => block.number), Array.from({ length: target }, (_, index) => index));
    assert.ok(prefix.blocks.every(block => block.event_count === 0));
    await verifyIndependentState();
    holdLogs = true;
    const failedStart = calls.length, inFlight = start();
    await within(entered, 20000, 'Actual CLI entering its target log-response boundary');
    assert.equal(heldReplies, 1); assert.equal(inFlight.closed, false);
    assert.equal(captureCommitted().snapshot, prefix.snapshot);
    assert.deepEqual(queriedHeights(failedStart), [target]);
    await verifyIndependentState();
    // Only this fixture changes the development chain. Reuse the exact signed
    // transaction at the same native nonce and height on the replacement branch.
    assert.equal(await rpc(chain.provider.send('evm_revert', [snapshot])), true);
    assert.equal(await rpc(chain.provider.getBlockNumber()), target - 1);
    await rpc(chain.provider.send('evm_increaseTime', [5]));
    assert.equal(await rpc(chain.provider.send('eth_sendRawTransaction', [raw])), txHash);
    const replacement = await rpc(chain.provider.getTransactionReceipt(txHash)); assert.ok(replacement?.status === 1);
    assert.equal(replacement.blockNumber, target); assert.notEqual(replacement.blockHash, oldReceipt.blockHash);
    assert.deepEqual(settlementLogs(replacement).map(log => ({ index: log.index, topics: [...log.topics], data: log.data })),
      oldLogs.map(log => ({ index: log.index, topics: [...log.topics], data: log.data })));
    assert.equal((await rpc(chain.provider.getBlock(target)))!.parentHash, previous.hash);
    await rpc(chain.provider.send('evm_mine', []));
    await verifyIndependentState();
    released = true; release();
    const failed = await finish(inFlight, 1);
    assert.equal(failed.output.stdout, '');
    assert.deepEqual(failed.output.stderr.split(/\r?\n/).filter(line => line.startsWith('Event indexing stopped:')),
      ['Event indexing stopped: indexed checkpoint is no longer canonical; retained observations need review']);
    assert.deepEqual(evidence, [
      { kind: 'header', hash: oldReceipt.blockHash.toLowerCase(), status: 200, afterRelease: false },
      { kind: 'logs', hash: oldReceipt.blockHash.toLowerCase(), status: 200, afterRelease: false },
      { kind: 'header', hash: replacement.blockHash.toLowerCase(), status: 200, afterRelease: true }
    ]);
    assert.equal(captureCommitted().snapshot, prefix.snapshot, 'Refusal must retain the exact prefix before any recovery writer opens');
    await verifyIndependentState();
    const recoveryStart = calls.length, recovered = report(await finish(start()));
    assert.equal(recovered.fromBlock, target); assert.equal(recovered.nextBlock, target + 1);
    assert.equal(recovered.indexedBlocks, 1); assert.equal(recovered.indexedEvents, 2);
    assert.deepEqual(recovered.checkpoint, { number: target, hash: replacement.blockHash.toLowerCase() });
    assert.deepEqual(queriedHeights(recoveryStart), [target]);
    const retained = captureCommitted(), logs = settlementLogs(replacement);
    assert.equal(retained.blocks.length, target + 1); assert.equal(retained.events.length, 2);
    assert.deepEqual(retained.blocks.slice(0, target), prefix.blocks); assert.deepEqual(retained.context, prefix.context);
    assert.equal(retained.blocks[target].hash, replacement.blockHash.toLowerCase()); assert.equal(retained.blocks[target].event_count, 2);
    const expectedEvents = logs.map((log, index) => ({ block_number: target, block_hash: replacement.blockHash.toLowerCase(),
      transaction_hash: txHash.toLowerCase(), transaction_index: replacement.index, log_index: log.index,
      payment_id: payments[index].paymentId, payer: payments[index].payer.toLowerCase(), payee: payments[index].payee.toLowerCase(),
      token: payments[index].token.toLowerCase(), amount: payments[index].amount, nonce: payments[index].nonce,
      topics: log.topics.map(item => item.toLowerCase()), data: log.data.toLowerCase() }));
    assert.deepEqual(retained.events.map(event => ({ ...event, topics: JSON.parse(String(event.topics)) })), expectedEvents);
    assert.equal(new Set(retained.events.map(event => event.transaction_hash)).size, 1);
    assert.equal(new Set(retained.events.map(event => event.log_index)).size, 2);
    await verifyIndependentState();
    const repeatStart = calls.length, repeated = report(await finish(start()));
    assert.equal(repeated.fromBlock, target + 1); assert.equal(repeated.nextBlock, target + 1);
    assert.equal(repeated.indexedBlocks, 0); assert.equal(repeated.indexedEvents, 0);
    assert.deepEqual(repeated.checkpoint, recovered.checkpoint); assert.deepEqual(queriedHeights(repeatStart), []);
    assert.equal(captureCommitted().snapshot, retained.snapshot); assert.equal(heldReplies, 1);
    assert.equal(new Set(children.map(child => child.child.pid)).size, 4); assert.ok(children.every(child => child.closed));
    assert.equal(calls.some(call => call.method === 'eth_sendRawTransaction' || call.method === 'eth_sendTransaction'), false);
    await verifyIndependentState();
    t.diagnostic(JSON.stringify({ actualCliLifetimes: children.length, faultKills: 0, targetBlock: target,
      sameTransactionOnBothBranches: true, replacedBlockHashesDiffer: true, heldGenuineLogReplies: heldReplies,
      targetEvidenceHttpStatuses: evidence.slice(0, 3).map(item => item.status), postLogCanonicalReread: true,
      retainedPrefixBlocks: prefix.blocks.length, refusedCheckpoint: target - 1, refusedTargetBlocks: 0, refusedTargetEvents: 0,
      resumedFromBlock: recovered.fromBlock, recoveredBlocks: 1, recoveredEvents: 2,
      repeatedAddedBlocks: 0, repeatedAddedEvents: 0, retainedFinancialQueuedRecords: 1,
      financialProjectionUnchanged: true, parentTotalChangesUnchanged: true, indexerNativeNonceUnchanged: true }));
    completed = true;
  } finally {
    cleaning = true; release(); const failures: unknown[] = [];
    async function cleanup(action: () => unknown) { try { await action(); } catch (error) { failures.push(error); } }
    for (const child of children) await cleanup(() => stopChild(child));
    await cleanup(() => within(Promise.all(children.map(child => child.exit)), 6000, 'Every in-flight reorganization child close'));
    await cleanup(() => financial?.close());
    await cleanup(() => { relay?.closeAllConnections(); return relay?.listening
      ? within(new Promise<void>((done, fail) => relay!.close(error => error ? fail(error) : done())), 8000, 'Reorganization relay close')
      : Promise.resolve(); });
    await cleanup(() => within<unknown>(startup ?? Promise.resolve(), 8000, 'Reorganization chain startup cleanup'));
    await cleanup(() => within(chain?.close() ?? Promise.resolve(), 8000, 'Reorganization chain close'));
    await cleanup(() => within(Promise.allSettled([...requests]), 8000, 'Reorganization request cleanup'));
    if (directory && completed && failures.length === 0) await cleanup(() => {
      assert.ok(children.every(child => child.closed));
      const absolute = realpathSync(directory!);
      assert.equal(dirname(absolute), realpathSync(workRoot));
      assert.equal(dirname(resolve(directory!)), workRoot); assert.ok(basename(absolute).startsWith(scratchPrefix));
      rmSync(absolute, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'In-flight reorganization native cleanup failed');
  }
});
