import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareObservationBatchFiles, compareObservationFiles, MAX_COMPARISON_BATCH_RECORDS } from '../src/observation-comparison.ts';

export const observationComparisonUsage = 'Usage: npm run compare:observation -- <financial.sqlite> <observations.sqlite> <payer:paymentId>';
const batchUsage = 'Batch: npm run compare:observation -- --batch <financial.sqlite> <observations.sqlite> <payer:paymentId>...';

function comparisonOutput(args: string[]): string {
  if (args.length === 1 && args[0] === '--help') return observationComparisonUsage + '\n' + batchUsage + '\n';
  if (args[0] === '--batch') {
    if (args.length < 4 || args.length > MAX_COMPARISON_BATCH_RECORDS + 3) throw new Error();
    const output = JSON.stringify(compareObservationBatchFiles(args[1], args[2], args.slice(3))) + '\n';
    if (Buffer.byteLength(output, 'utf8') > 24576) throw new Error();
    return output;
  }
  if (args.length !== 3) throw new Error();
  return JSON.stringify(compareObservationFiles(args[0], args[1], args[2])) + '\n';
}

async function writeOutput(output: string) {
  try {
    await new Promise<void>((done, fail) => {
      // A failed write can call its callback before emitting the stream error.
      process.stdout.once('error', fail);
      process.stdout.write(output, error => {
        if (error) fail(error);
        else done();
      });
    });
  } catch {
    process.exitCode = 1;
    console.error('Observation comparison stopped: output could not be written');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let output: string | undefined;
  try {
    output = comparisonOutput(process.argv.slice(2));
  } catch {
    console.error('Observation comparison stopped: explicit arguments or stored evidence are invalid');
    process.exitCode = 1;
  }
  if (output !== undefined) await writeOutput(output);
}
