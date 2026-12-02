import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { EventObservationStore } from '../../src/event-index-store.ts';
import type { IndexedBlock, ObservationContext, ObservedSettlement } from '../../src/event-observation.ts';

// Test-only process: park inside the actual append transaction before COMMIT.
// Its parent owns the directory, verifies a fresh committed reader, then SIGKILLs.
try {
  const path = process.argv[2];
  if (!path || !isAbsolute(path)) throw new Error();
  const input = JSON.parse(readFileSync(join(dirname(path), 'event-index-crash-input.json'), 'utf8')) as {
    context: ObservationContext; block: IndexedBlock; events: ObservedSettlement[];
  };
  const store = new EventObservationStore(path, input.context);
  const expected = store.checkpoint(), nativeExec = store.db.exec.bind(store.db);
  store.db.exec = function (sql: string) {
    if (sql === 'COMMIT') {
      const checkpoint = store.checkpoint();
      const witness = { pid: process.pid, transactionOpen: store.db.isTransaction,
        blocks: store.db.prepare('SELECT COUNT(*) AS count FROM observed_blocks').get()!.count,
        events: store.db.prepare('SELECT COUNT(*) AS count FROM observed_events').get()!.count,
        checkpoint };
      const temporary = join(dirname(path), 'event-index-before-commit.json.tmp');
      writeFileSync(temporary, JSON.stringify(witness),
        { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(temporary, join(dirname(path), 'event-index-before-commit.json'));
      const parked = new Int32Array(new SharedArrayBuffer(4));
      for (;;) Atomics.wait(parked, 0, 0);
    }
    return nativeExec(sql);
  };
  store.appendBlock(expected, input.block, input.events);
  throw new Error();
} catch {
  console.error('Event-index crash fixture could not reach its checkpoint');
  process.exitCode = 1;
}
