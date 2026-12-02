import assert from 'node:assert/strict';
import { isAbsolute, resolve } from 'node:path';
import { test } from 'node:test';
import { eventIndexerConfiguration } from '../scripts/index-events.ts';

const settings = {
  RPC_URL: 'http://127.0.0.1:8545', CHAIN_ID: '31337', ROUTER_ADDRESS: '0x' + '12'.repeat(20),
  INDEXER_DB_PATH: 'data/test-observations.sqlite', INDEX_FROM_BLOCK: '0'
};

test('event indexer configuration requires its own database and reads no signer or financial credentials', () => {
  const allowed = new Set([...Object.keys(settings), 'RPC_TIMEOUT_MS', 'INDEX_CONFIRMATIONS', 'INDEX_MAX_BLOCKS']);
  const env = new Proxy(settings as Record<string, string | undefined>, {
    get(target, key) {
      assert.ok(typeof key === 'string' && allowed.has(key), 'Indexer must read only explicit observation settings');
      return target[key];
    }
  });
  const config = eventIndexerConfiguration(env);
  assert.equal(config.databasePath, resolve(settings.INDEXER_DB_PATH));
  assert.equal(isAbsolute(config.databasePath), true);
  assert.deepEqual({ ...config, databasePath: 'owned-observation-path' }, {
    rpcUrl: 'http://127.0.0.1:8545/', rpcTimeoutMs: 5000, chainId: 31337,
    router: settings.ROUTER_ADDRESS, databasePath: 'owned-observation-path', startBlock: 0,
    confirmations: 2, maxBlocks: 32
  });
  const { INDEXER_DB_PATH: _unused, ...withoutObservationPath } = settings;
  assert.throws(() => eventIndexerConfiguration({ ...withoutObservationPath, DB_PATH: 'financial.sqlite' }),
    { message: 'Invalid event indexer configuration' });
});

test('event indexer configuration refuses invalid identity and unsupported client bounds', () => {
  const mutations: Record<string, string | undefined>[] = [
    { RPC_URL: undefined }, { RPC_URL: 'file:///tmp/node' }, { CHAIN_ID: '0' }, { CHAIN_ID: '31337\n' },
    { ROUTER_ADDRESS: '0x' + '00'.repeat(20) }, { ROUTER_ADDRESS: 'invalid' },
    { INDEXER_DB_PATH: '' }, { INDEXER_DB_PATH: ':memory:' }, { INDEX_FROM_BLOCK: undefined },
    { INDEX_FROM_BLOCK: '-1' }, { INDEX_FROM_BLOCK: '9007199254740991' }, { INDEX_FROM_BLOCK: '1.5' },
    { INDEX_CONFIRMATIONS: '0' }, { INDEX_CONFIRMATIONS: '1025' },
    { INDEX_MAX_BLOCKS: '0' }, { INDEX_MAX_BLOCKS: '65' }, { RPC_TIMEOUT_MS: '60001' }
  ];
  for (const mutation of mutations)
    assert.throws(() => eventIndexerConfiguration({ ...settings, ...mutation }),
      { message: 'Invalid event indexer configuration' });
});

test('event indexer configuration retains explicit bounded start and confirmation policy', () => {
  const config = eventIndexerConfiguration({ ...settings, INDEX_FROM_BLOCK: '42',
    INDEX_CONFIRMATIONS: '4', INDEX_MAX_BLOCKS: '64', RPC_TIMEOUT_MS: '2500' });
  assert.deepEqual({ start: config.startBlock, confirmations: config.confirmations,
    blocks: config.maxBlocks, timeout: config.rpcTimeoutMs }, { start: 42, confirmations: 4, blocks: 64, timeout: 2500 });
});
