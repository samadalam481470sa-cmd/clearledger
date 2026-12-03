import { spawn, type ChildProcess } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outputLimit = 65_536;
const settings = [
  'RPC_URL', 'CHAIN_ID', 'ROUTER_ADDRESS', 'INDEXER_DB_PATH', 'INDEX_FROM_BLOCK',
  'INDEX_CONFIRMATIONS', 'INDEX_MAX_BLOCKS', 'RPC_TIMEOUT_MS', 'DB_PATH', 'TEMP', 'TMP', 'TMPDIR'
] as const;

export interface IndexerCliHandle {
  child: ChildProcess;
  closed: boolean;
  output: { stdout: string; stderr: string; overflow: boolean; spawnFailed: boolean };
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Launch the actual one-pass entry point; optional preload is test instrumentation only. */
export function startEventIndexer(env: Record<string, string | undefined>,
  register: (handle: IndexerCliHandle) => void, preload?: string): IndexerCliHandle {
  const selected: Record<string, string> = {};
  for (const name of settings) {
    const value = env[name];
    if (value !== undefined) selected[name] = value;
  }
  const imports = preload === undefined ? [] : ['--import', preload];
  const child = spawn(process.execPath, ['--import', 'tsx', ...imports, 'scripts/index-events.ts'], {
    cwd: projectRoot,
    // Only ordinary runtime paths are inherited. These fixed invalid sentinels
    // demonstrate that indexing does not require actual signer/API credentials.
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
      TSX_DISABLE_CACHE: '1', RELAYER_PRIVATE_KEY: 'unused-indexer-signer-sentinel',
      API_KEY: 'unused-indexer-api-sentinel', ...selected },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  const output = { stdout: '', stderr: '', overflow: false, spawnFailed: false };
  const captured = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  let handle!: IndexerCliHandle;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('close', (code, signal) => { handle.closed = true; done({ code, signal }); });
  });
  handle = { child, closed: false, output, exit };
  child.once('error', () => { output.spawnFailed = true; });
  for (const [stream, field] of [[child.stdout!, 'stdout'], [child.stderr!, 'stderr']] as const) {
    stream.on('data', (chunk: Buffer) => {
      const remaining = outputLimit - captured[field].length;
      if (chunk.length > remaining) output.overflow = true;
      if (remaining > 0) {
        captured[field] = Buffer.concat([captured[field], chunk.subarray(0, remaining)]);
        output[field] = captured[field].toString('utf8');
      }
    });
  }
  // Registration is synchronous and precedes the caller's first await, including
  // startup failures and CLI configuration refusals.
  register(handle);
  return handle;
}

const stopping = new WeakMap<IndexerCliHandle, Promise<void>>();

/** SIGKILL is cleanup only; completion means the child's close event was seen. */
export function stopEventIndexer(handle: IndexerCliHandle): Promise<void> {
  let pending = stopping.get(handle);
  if (!pending) {
    pending = (async () => {
      if (!handle.closed && handle.child.exitCode === null && handle.child.signalCode === null) {
        try { handle.child.kill('SIGKILL'); }
        catch { if (!handle.closed) throw new Error('Indexer test child could not be terminated'); }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([handle.exit, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Indexer child close exceeded its test bound')), 6000);
        })]);
      } finally { clearTimeout(timer); }
    })();
    stopping.set(handle, pending);
  }
  return pending;
}
