import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { type DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractFactory, id, type ContractTransactionResponse } from 'ethers';
import solc from 'solc';
import { compile } from '../scripts/compile.ts';
import { localChain } from '../scripts/local-chain.ts';
import { EventObservationStore } from '../src/event-index-store.ts';
import { domain, paymentTypes, type Payment } from '../src/payment.ts';
import { Store } from '../src/store.ts';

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

interface ChildHandle {
  child: ChildProcess;
  closed: boolean;
  output: { stdout: string; stderr: string; overflow: boolean; spawnFailed: boolean };
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startIndexer(env: Record<string, string | undefined>, register: (child: ChildHandle) => void): ChildHandle {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/index-events.ts'], {
    cwd: projectRoot,
    // Pass only the one-pass indexer's configuration and ordinary runtime paths.
    // Sentinel credentials prove this entry point does not require a signer/API.
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
      TSX_DISABLE_CACHE: '1', RELAYER_PRIVATE_KEY: 'unused-indexer-signer-sentinel',
      API_KEY: 'unused-indexer-api-sentinel', ...env },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  const output = { stdout: '', stderr: '', overflow: false, spawnFailed: false };
  let handle!: ChildHandle;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('close', (code, signal) => { handle.closed = true; done({ code, signal }); });
  });
  handle = { child, closed: false, output, exit };
  register(handle);
  child.once('error', () => { output.spawnFailed = true; });
  for (const [stream, field] of [[child.stdout!, 'stdout'], [child.stderr!, 'stderr']] as const) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (output[field].length + chunk.length > 65536) output.overflow = true;
      output[field] = (output[field] + chunk).slice(0, 65536);
    });
  }
  return handle;
}

async function stopChild(handle: ChildHandle) {
  if (!handle.closed && handle.child.exitCode === null && handle.child.signalCode === null) {
    try { handle.child.kill('SIGKILL'); }
    catch { if (!handle.closed) throw new Error('Indexer test child could not be terminated'); }
  }
  await within(handle.exit, 6000, 'Indexer child close');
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
