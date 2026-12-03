import { mkdirSync } from 'node:fs';
import { Wallet } from 'ethers';
import { connectRouter } from './chain.ts';
import { Store } from './store.ts';
import { PaymentService } from './service.ts';
import { makeServer } from './http.ts';
import { createRpcProvider } from './rpc.ts';
import { createShutdown, startWorker } from './lifecycle.ts';
import { parseAssetMetadata } from './assets.ts';
import { bindDatabaseContext } from './database-context.ts';
import { acquireDatabaseOwnership } from './database-ownership.ts';
import { listenLoopback } from './listener.ts';
import { rpcStartupNumbers } from './rpc-startup-config.ts';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Set environment variable ' + name);
  return value;
}
const assetMetadata = parseAssetMetadata(process.env.ASSET_METADATA);
const { chainId, confirmations, port, rpcTimeoutMs } = rpcStartupNumbers(process.env);
const provider = createRpcProvider(required('RPC_URL'), rpcTimeoutMs);
const network = await provider.getNetwork();
if (network.chainId !== BigInt(chainId)) throw new Error('Chain ID mismatch');
const relayer = new Wallet(required('RELAYER_PRIVATE_KEY'), provider);
const address = required('ROUTER_ADDRESS');
if (await provider.getCode(address) === '0x') throw new Error('Router contract is missing');
const router = connectRouter(address, relayer);
if (!await router.hasRole(await router.SETTLER_ROLE(), relayer.address)) throw new Error('Relayer lacks settlement role');
const apiKey = required('API_KEY');
if (apiKey.length < 32) throw new Error('API_KEY must have at least 32 characters');
const genesis = await provider.getBlock(0).catch(() => {
  provider.destroy();
  throw new Error('Could not verify chain genesis');
});
if (!genesis || genesis.number !== 0 || !genesis.hash) {
  provider.destroy();
  throw new Error('Could not verify chain genesis');
}
mkdirSync('data', { recursive: true });
const ownership = (() => {
  try { return acquireDatabaseOwnership(process.env.DB_PATH ?? 'data/clearledger.sqlite'); }
  catch (error) { provider.destroy(); throw error; }
})();
const store = (() => {
  let opened: Store | undefined;
  try {
    opened = new Store(ownership.databasePath);
    bindDatabaseContext(opened.db, { chainId, genesisHash: genesis.hash, router: address, relayer: relayer.address });
    return opened;
  } catch (error) {
    provider.destroy();
    // Release only after the financial connection is known to be closed. If
    // its constructor/close fails, retain ownership until this process exits.
    if (opened) { opened.close(); ownership.release(); }
    throw error;
  }
})();
const service = new PaymentService(store, provider, relayer, router, chainId, address, confirmations);
const server = makeServer({ service, apiKey, port, mode: 'rpc', assetMetadata });
try { await listenLoopback(server, port); }
catch {
  provider.destroy();
  // No worker or HTTP operation started. Retain ownership if Store close fails.
  store.close();
  ownership.release();
  throw new Error('Could not start loopback HTTP listener; check PORT and port availability');
}
const boundPort = (server.address() as { port: number }).port;
console.log('ClearLedger RPC mode: http://127.0.0.1:' + boundPort);
const worker = startWorker(() => service.tick(), { onError: () => console.error('Worker waiting for RPC recovery') });
const shutdown = createShutdown({
  stopWorker: () => worker.stop(),
  drainRequests: () => server.drainRequests(),
  closeServer: () => new Promise<void>((resolveClose, reject) => {
    server.close(error => error ? reject(error) : resolveClose());
    server.closeIdleConnections();
  }),
  closeResources: () => { provider.destroy(); store.close(); ownership.release(); }
});
let shuttingDown = false;
function onSignal() {
  if (shuttingDown) return;
  shuttingDown = true;
  void shutdown().then(result => {
    if (result === 'closed') process.exitCode = 0;
    else {
      console.error('ClearLedger shutdown could not finish safely; inspect durable state on restart');
      process.exit(1);
    }
  });
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

