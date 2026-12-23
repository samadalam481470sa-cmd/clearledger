import { type AssetTotal } from './dashboard.ts';

export const TOTALS_INTEGRITY_ERROR = 'Stored journal data is invalid; totals are unavailable';
export type TotalsReport = { assets: AssetTotal[]; integrityError?: never } |
  { assets: null; integrityError: typeof TOTALS_INTEGRITY_ERROR };
export interface TotalsState {
  assets: AssetTotal[] | null;
  integrityError: typeof TOTALS_INTEGRITY_ERROR | '';
  transportError: string;
}
type TotalsEvent = { type: 'report'; report: unknown } |
  { type: 'transport-error'; error: unknown } | { type: 'reset' };

const assetAddress = /^0x[0-9a-f]{40}(?![\s\S])/;
const baseUnits = /^(?:0|[1-9][0-9]{0,93})(?![\s\S])/;
function isTotalsReport(value: unknown): value is TotalsReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const report = value as Record<string, unknown>;
  if (report.assets === null) return report.integrityError === TOTALS_INTEGRITY_ERROR;
  if (!Array.isArray(report.assets) || report.integrityError !== undefined) return false;
  const seen = new Set<string>();
  const maximumSafeCount = BigInt(Number.MAX_SAFE_INTEGER);
  let settledPayments = 0n;
  let reviewPayments = 0n;
  for (const asset of report.assets) {
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) return false;
    const row = asset as Record<string, unknown>;
    if (typeof row.token !== 'string' || !assetAddress.test(row.token) ||
      row.token === '0x0000000000000000000000000000000000000000' || seen.has(row.token) ||
      !Number.isSafeInteger(row.settledPayments) || (row.settledPayments as number) < 0 ||
      !Number.isSafeInteger(row.reviewPayments) || (row.reviewPayments as number) < 0 ||
      typeof row.settledBaseUnits !== 'string' || !baseUnits.test(row.settledBaseUnits) ||
      typeof row.reviewBaseUnits !== 'string' || !baseUnits.test(row.reviewBaseUnits)) return false;
    seen.add(row.token);
    settledPayments += BigInt(row.settledPayments as number);
    reviewPayments += BigInt(row.reviewPayments as number);
    if (settledPayments > maximumSafeCount || reviewPayments > maximumSafeCount) return false;
  }
  return true;
}

export function emptyTotals(): TotalsState { return { assets: null, integrityError: '', transportError: '' }; }

/** Known corruption invalidates cached numbers until a valid report replaces it. */
export function reduceTotals(state: TotalsState, event: TotalsEvent): TotalsState {
  if (event.type === 'reset') return emptyTotals();
  if (event.type === 'transport-error') return { ...state,
    transportError: event.error instanceof Error ? event.error.message : 'Unable to load asset volumes' };
  if (!isTotalsReport(event.report))
    return { assets: null, integrityError: TOTALS_INTEGRITY_ERROR, transportError: '' };
  if (event.report.assets === null)
    return { assets: null, integrityError: TOTALS_INTEGRITY_ERROR, transportError: '' };
  return { assets: event.report.assets, integrityError: '', transportError: '' };
}

export function totalsCounts(state: TotalsState) {
  return { assets: state.assets?.length ?? null,
    completed: state.assets?.reduce((count, asset) => count + asset.settledPayments, 0) ?? null,
    review: state.assets?.reduce((count, asset) => count + asset.reviewPayments, 0) ?? null };
}
