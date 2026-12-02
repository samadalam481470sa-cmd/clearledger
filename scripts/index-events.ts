import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getAddress, ZeroAddress } from 'ethers';
import { createRpcProvider } from '../src/rpc.ts';
import { EventObservationStore, EventObservationStoreError } from '../src/event-index-store.ts';
import { EventIndexEvidenceInvalid, EventIndexEvidenceUnavailable, EventIndexReorganization,
  indexSettlementEvents } from '../src/event-indexer.ts';
import { MAX_INDEXED_BLOCK, normalizeObservationContext } from '../src/event-observation.ts';

class ConfigurationError extends Error {}
export interface EventIndexerConfiguration {
  rpcUrl: string; rpcTimeoutMs: number; chainId: number; router: string;
  databasePath: string; startBlock: number; confirmations: number; maxBlocks: number;
}

/** Explicit observation settings never fall back to the financial DB or signer. */
export function eventIndexerConfiguration(env: Record<string, string | undefined>): EventIndexerConfiguration {
  try {
    function integer(name: string, minimum: number, maximum: number, fallback?: string) {
      const input = env[name] ?? fallback;
      if (input === undefined || !/^(0|[1-9][0-9]*)(?![\s\S])/.test(input)) throw new ConfigurationError();
      const value = Number(input);
      if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new ConfigurationError();
      return value;
    }
    const rpc = new URL(env.RPC_URL ?? '');
    if (rpc.protocol !== 'http:' && rpc.protocol !== 'https:') throw new ConfigurationError();
    const router = getAddress(env.ROUTER_ADDRESS ?? '').toLowerCase();
    if (router === ZeroAddress) throw new ConfigurationError();
    const path = env.INDEXER_DB_PATH;
    if (!path?.trim() || path === ':memory:' || path.includes('\0')) throw new ConfigurationError();
    return {
      rpcUrl: rpc.href, rpcTimeoutMs: integer('RPC_TIMEOUT_MS', 1, 60_000, '5000'),
      chainId: integer('CHAIN_ID', 1, Number.MAX_SAFE_INTEGER), router,
      databasePath: resolve(path), startBlock: integer('INDEX_FROM_BLOCK', 0, MAX_INDEXED_BLOCK),
      confirmations: integer('INDEX_CONFIRMATIONS', 1, 1024, '2'),
      maxBlocks: integer('INDEX_MAX_BLOCKS', 1, 64, '32')
    };
  } catch { throw new ConfigurationError('Invalid event indexer configuration'); }
}

export async function runEventIndexer(env: Record<string, string | undefined>) {
  const config = eventIndexerConfiguration(env);
  const provider = createRpcProvider(config.rpcUrl, config.rpcTimeoutMs);
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== BigInt(config.chainId)) throw new EventIndexEvidenceInvalid();
    const genesis = await provider.getBlock(0);
    if (!genesis || genesis.number !== 0 || !genesis.hash) throw new EventIndexEvidenceUnavailable();
    if (await provider.getCode(config.router) === '0x') throw new EventIndexEvidenceInvalid();
    const context = normalizeObservationContext({ chainId: config.chainId, genesisHash: genesis.hash,
      router: config.router, startBlock: config.startBlock, confirmations: config.confirmations });
    mkdirSync(dirname(config.databasePath), { recursive: true });
    const store = new EventObservationStore(config.databasePath, context);
    try { return await indexSettlementEvents(store, provider, config.maxBlocks); }
    finally { store.close(); }
  } finally { provider.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify({ result: 'indexed', ...await runEventIndexer(process.env) })); }
  catch (error) {
    const message = error instanceof EventIndexReorganization
      ? 'indexed checkpoint is no longer canonical; retained observations need review'
      : error instanceof EventIndexEvidenceInvalid ? 'invalid settlement or canonical block evidence'
      : error instanceof EventIndexEvidenceUnavailable ? 'canonical chain evidence is unavailable'
      : error instanceof EventObservationStoreError ? 'observation database or context is invalid'
      : error instanceof ConfigurationError ? 'invalid configuration'
      : 'RPC or observation storage operation failed';
    console.error('Event indexing stopped: ' + message);
    process.exitCode = 1;
  }
}
