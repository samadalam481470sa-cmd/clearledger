import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareObservationBatchFiles, compareObservationFiles, MAX_COMPARISON_BATCH_RECORDS } from '../src/observation-comparison.ts';

export const observationComparisonUsage = 'Usage: npm run compare:observation -- <financial.sqlite> <observations.sqlite> <payer:paymentId>';
const batchUsage = 'Batch: npm run compare:observation -- --batch <financial.sqlite> <observations.sqlite> <payer:paymentId>...';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(observationComparisonUsage + '\n' + batchUsage);
  else {
    try {
      if (args[0] === '--batch') {
        if (args.length < 4 || args.length > MAX_COMPARISON_BATCH_RECORDS + 3) throw new Error();
        const output = JSON.stringify(compareObservationBatchFiles(args[1], args[2], args.slice(3))) + '\n';
        if (Buffer.byteLength(output, 'utf8') > 24576) throw new Error();
        process.stdout.write(output);
      } else {
        if (args.length !== 3) throw new Error();
        console.log(JSON.stringify(compareObservationFiles(args[0], args[1], args[2])));
      }
    } catch {
      console.error('Observation comparison stopped: explicit arguments or stored evidence are invalid');
      process.exitCode = 1;
    }
  }
}
