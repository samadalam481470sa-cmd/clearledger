import { requestWithTimeout } from './request.ts';

export const RECONCILIATION_TIMEOUT_MESSAGE =
  'Reconciliation response timed out. The server may still finish; refresh history before retrying.';

/** Bound the dashboard response wait, without cancelling the server's scan. */
export async function requestReconciliation<T>(send: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal, timeoutMs = 60_000): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw new RangeError('Reconciliation timeout must be an integer from 1 to 2147483647 milliseconds');
  return requestWithTimeout(send, parentSignal, timeoutMs, RECONCILIATION_TIMEOUT_MESSAGE);
}
