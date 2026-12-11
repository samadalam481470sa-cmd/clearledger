import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outputLimit = 32768;

export interface ComparisonCliHandle {
  process: ChildProcess;
  closed: boolean;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: { stdout: string; stderr: string; overflow: boolean; spawnFailed: boolean };
}

/** Launch the actual offline CLI with no inherited RPC, signer or API credentials. */
export function startObservationComparison(args: string[], directory: string,
  register: (handle: ComparisonCliHandle) => void, extra: Record<string, string> = {}): ComparisonCliHandle {
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', 'scripts/compare-observation.ts', ...args], {
      cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        TSX_DISABLE_CACHE: '1', TMP: directory, TEMP: directory, TMPDIR: directory,
        RELAYER_PRIVATE_KEY: 'unused-comparison-signer-canary', API_KEY: 'unused-comparison-api-canary', ...extra }
    });
  } catch { throw new Error('Observation comparison process could not start'); }
  const output = { stdout: '', stderr: '', overflow: false, spawnFailed: false };
  let handle!: ComparisonCliHandle;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('close', (code, signal) => { handle.closed = true; done({ code, signal }); });
  });
  handle = { process: child, closed: false, exit, output };
  child.once('error', () => { output.spawnFailed = true; });
  // Ownership precedes pipe setup even when failed startup leaves no streams.
  register(handle);
  for (const [stream, field] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']] as const) {
    if (!stream) { output.spawnFailed = true; continue; }
    stream.setEncoding('utf8'); stream.on('data', (chunk: string) => {
      if (output[field].length + chunk.length > outputLimit) { output.overflow = true; return; }
      output[field] += chunk;
    });
  }
  return handle;
}

const stopping = new WeakMap<ComparisonCliHandle, Promise<void>>();

/** SIGKILL is bounded cleanup of this registered process; resolve only after close. */
export function stopObservationComparison(handle: ComparisonCliHandle): Promise<void> {
  let pending = stopping.get(handle);
  if (!pending) {
    pending = (async () => {
      if (handle.closed) return;
      if (handle.process.exitCode === null && handle.process.signalCode === null) {
        try { handle.process.kill('SIGKILL'); }
        catch { if (!handle.closed) throw new Error('Observation comparison process could not be terminated'); }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([handle.exit, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Observation comparison process close exceeded its bound')), 6000);
        })]);
      } finally { clearTimeout(timer); }
    })();
    stopping.set(handle, pending);
  }
  return pending;
}
