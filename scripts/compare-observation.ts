import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareObservationFiles } from '../src/observation-comparison.ts';

export const observationComparisonUsage = 'Usage: npm run compare:observation -- <financial.sqlite> <observations.sqlite> <payer:paymentId>';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(observationComparisonUsage);
  else {
    try {
      if (args.length !== 3) throw new Error();
      console.log(JSON.stringify(compareObservationFiles(args[0], args[1], args[2])));
    } catch {
      console.error('Observation comparison stopped: explicit arguments or stored evidence are invalid');
      process.exitCode = 1;
    }
  }
}
