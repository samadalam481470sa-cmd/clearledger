import { ASSET_SYMBOL_PATTERN, MAX_ASSET_METADATA, type AssetMetadata } from '../shared/asset-metadata.ts';
import { requestWithTimeout } from './request.ts';

export const PAGE_SIZE = 25;
export type PaymentStatus = 'queued' | 'broadcast' | 'settled' | 'failed' | 'review';
export type StatusFilter = PaymentStatus | 'all';
export interface Payment {
  paymentId: string; payer: string; payee: string; token: string;
  amount: string; nonce: string; deadline: string;
}
export interface PaymentRow {
  id: string; status: PaymentStatus; tx_hash: string | null; created_at: string;
  block_number: number | null; error: string | null; payment: Payment | null;
  integrityError?: string;
}
export interface JournalRow {
  payment_id: string; token: string; debit_account: string; credit_account: string;
  amount: string; tx_hash: string; block_number: number; block_hash: string;
}
export interface Overview {
  mode: string; chainId: number; router: string; currency?: string; payer?: string;
  payee?: string; token?: string; validators?: number; consensus?: string;
  perPaymentLimit?: string; dailyLimit?: string; confirmations: number;
  assetMetadata?: AssetMetadata[];
  block: { number: number; hash: string; timestamp: number } | null;
  payments: PaymentRow[]; journals: JournalRow[];
  audit: { sequence: number; action: string; at: string; payment_id: string; detail: string }[];
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonnegativeSafeInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const paymentStatuses = new Set<PaymentStatus>(['queued', 'broadcast', 'settled', 'failed', 'review']);
const paymentRowIdPattern = /^0x[0-9a-f]{40}:0x[0-9a-f]{64}(?![\\s\\S])/;
const isPaymentRowId = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 109 && paymentRowIdPattern.test(value);
const maxUint256 = 1n << 256n;

const isHash32 = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length !== 66 || !value.startsWith('0x')) return false;
  for (let i = 2; i < value.length; i++) {
    const char = value.charCodeAt(i);
    if (!((char >= 48 && char <= 57) || (char >= 65 && char <= 70) || (char >= 97 && char <= 102))) return false;
  }
  return true;
};

const isUint256 = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 78 ||
    (value.length > 1 && value.startsWith('0'))) return false;
  for (let i = 0; i < value.length; i++) {
    const char = value.charCodeAt(i);
    if (char < 48 || char > 57) return false;
  }
  return BigInt(value) < maxUint256;
};

const isBaseUnitAmount = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 ||
    (value.length > 1 && value.startsWith('0'))) return false;
  for (let i = 0; i < value.length; i++) {
    const char = value.charCodeAt(i);
    if (char < 48 || char > 57) return false;
  }
  return true;
};

export function isPaymentRow(value: unknown): value is PaymentRow {
  if (!isRecord(value) || !isPaymentRowId(value.id) || !paymentStatuses.has(value.status as PaymentStatus) ||
    !(value.tx_hash === null || isHash32(value.tx_hash)) || typeof value.created_at !== 'string' ||
    (value.block_number !== null && !isNonnegativeSafeInteger(value.block_number)) ||
    !isNullableString(value.error) ||
    (value.integrityError !== undefined && typeof value.integrityError !== 'string')) return false;
  const status = value.status as PaymentStatus;
  if ((status === 'queued' && (value.tx_hash !== null || value.block_number !== null)) ||
    (status === 'broadcast' && (value.tx_hash === null || value.block_number !== null)) ||
    (status === 'settled' && (value.tx_hash === null || value.block_number === null)) ||
    (status === 'failed' && value.block_number !== null) ||
    (status === 'review' && value.tx_hash === null)) return false;
  if (value.payment === null) return true;
  const payment = value.payment;
  if (!isRecord(payment) || !isHash32(payment.paymentId) ||
    !validAddress(payment.payer) || !validAddress(payment.payee) || !validAddress(payment.token) ||
    !isUint256(payment.amount) || !isUint256(payment.nonce) || !isUint256(payment.deadline)) return false;
  return value.id === payment.payer.toLowerCase() + ':' + payment.paymentId.toLowerCase();
}

export function isJournalRow(value: unknown): value is JournalRow {
  return isRecord(value) && isHash32(value.payment_id) && validAddress(value.token) &&
    validAddress(value.debit_account) && validAddress(value.credit_account) && isUint256(value.amount) &&
    isHash32(value.tx_hash) && isNonnegativeSafeInteger(value.block_number) && isHash32(value.block_hash);
}

const isAuditEvent = (value: unknown): value is Overview['audit'][number] =>
  isRecord(value) && isNonnegativeSafeInteger(value.sequence) && typeof value.action === 'string' &&
  typeof value.at === 'string' && typeof value.payment_id === 'string' && typeof value.detail === 'string';

/** Validate the overview fields used by dashboard rendering before storing an HTTP response. */
export function isOverviewReport(value: unknown): value is Overview {
  if (!isRecord(value) || typeof value.mode !== 'string' || value.mode.length === 0 ||
    !isNonnegativeSafeInteger(value.chainId) || value.chainId === 0 ||
    typeof value.router !== 'string' || !validAddress(value.router) ||
    !isNonnegativeSafeInteger(value.confirmations) || value.confirmations === 0 ||
    ['currency', 'payer', 'payee', 'token', 'consensus', 'perPaymentLimit', 'dailyLimit']
      .some(field => value[field] !== undefined && typeof value[field] !== 'string') ||
    (value.validators !== undefined && !isNonnegativeSafeInteger(value.validators)) ||
    !Array.isArray(value.payments) || !Array.isArray(value.journals) || !Array.isArray(value.audit)) return false;
  if (value.block !== null && (!isRecord(value.block) || !isNonnegativeSafeInteger(value.block.number) ||
    !isHash32(value.block.hash) || !isNonnegativeSafeInteger(value.block.timestamp))) return false;
  return value.payments.every(isPaymentRow) && value.journals.every(isJournalRow) && value.audit.every(isAuditEvent);
}
export interface AssetTotal {
  token: string; settledPayments: number; settledBaseUnits: string;
  reviewPayments: number; reviewBaseUnits: string;
}
export interface CursorPage<T> { items: T[]; nextCursor: string | null }
export interface PagerState<T> extends CursorPage<T> {
  page: number; loading: boolean; error: string;
}

export function pagePath(collection: 'payments' | 'journals', cursor?: string, status: StatusFilter = 'all') {
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor !== undefined) query.set('cursor', cursor);
  if (collection === 'payments' && status !== 'all') query.set('status', status);
  return collection + '?' + query.toString();
}

export type AssetContext = Pick<Overview, 'mode' | 'token'> & Partial<Pick<Overview, 'chainId' | 'assetMetadata'>>;
interface AssetRegistry {
  status: 'missing' | 'invalid' | 'ready';
  entries: AssetMetadata[];
}
const addressPattern = /^0x[0-9a-fA-F]{40}(?![\s\S])/;
const metadataKeys = new Set(['chainId', 'token', 'symbol', 'decimals', 'source']);
const validAddress = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 42 && addressPattern.test(value) && value !== '0x' + '0'.repeat(40);

/** Validate received display metadata independently of the server configuration. */
export function assetRegistry(overview?: AssetContext | null): AssetRegistry {
  if (!overview || overview.assetMetadata === undefined) return { status: 'missing', entries: [] };
  const registry = overview.assetMetadata;
  if (!Number.isSafeInteger(overview.chainId) || overview.chainId! <= 0 ||
    !Array.isArray(registry) || registry.length > MAX_ASSET_METADATA)
    return { status: 'invalid', entries: [] };
  const seen = new Set<string>();
  for (const item of registry) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => !metadataKeys.has(key)) ||
      !Number.isSafeInteger(item.chainId) || item.chainId <= 0 ||
      !validAddress(item.token) ||
      typeof item.symbol !== 'string' || !ASSET_SYMBOL_PATTERN.test(item.symbol) ||
      !Number.isInteger(item.decimals) || item.decimals < 0 || item.decimals > 255 ||
      (item.source !== 'configured' && item.source !== 'demo'))
      return { status: 'invalid', entries: [] };
    const key = item.chainId + ':' + item.token.toLowerCase();
    if (seen.has(key)) return { status: 'invalid', entries: [] };
    seen.add(key);
  }
  return { status: 'ready', entries: registry.filter(item => item.chainId === overview.chainId) };
}

export function assetMetadataFor(token: string, overview?: AssetContext | null):
  Pick<AssetMetadata, 'symbol' | 'decimals' | 'source'> | undefined {
  if (!validAddress(token)) return undefined;
  const registry = assetRegistry(overview);
  if (registry.status === 'ready')
    return registry.entries.find(item => item.token.toLowerCase() === token.toLowerCase());
  // Older demo responses did not include a registry. A present registry, even an
  // empty or invalid one, never authorizes this compatibility fallback.
  if (registry.status === 'missing' && overview?.mode === 'demo' && validAddress(overview.token) &&
    overview.token.toLowerCase() === token.toLowerCase())
    return { symbol: 'dUSD', decimals: 6, source: 'demo' };
  return undefined;
}

export function formatAssetAmount(amount: string, token: string, overview?: AssetContext | null) {
  const metadata = assetMetadataFor(token, overview);
  if (!metadata || !isBaseUnitAmount(amount))
    return { value: amount, unit: 'base units' };
  const n = BigInt(amount);
  if (metadata.decimals === 0) return { value: n.toString(), unit: metadata.symbol };
  const scale = 10n ** BigInt(metadata.decimals);
  const fraction = (n % scale).toString().padStart(metadata.decimals, '0').replace(/0+$/, '');
  return { value: (n / scale).toString() + (fraction ? '.' + fraction : '.00'), unit: metadata.symbol };
}

// Cursor history belongs to one collection/filter/authentication context. Create a
// fresh pager when that context changes; dispose prevents obsolete completions.
export class CursorPager<T> {
  private history: (string | undefined)[] = [undefined];
  private current?: AbortController;
  private version = 0;
  private disposed = false;
  private view: PagerState<T> = { items: [], nextCursor: null, page: 1, loading: false, error: '' };
  constructor(private readonly loader: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>,
    private readonly onChange: (state: PagerState<T>) => void,
    private readonly timeoutMs = 15_000,
    private readonly isItem?: (value: unknown) => value is T) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
      throw new RangeError('Page timeout must be an integer from 1 to 2147483647 milliseconds');
  }
  get state() { return this.view; }
  private publish(state: PagerState<T>) { this.view = state; this.onChange(state); }
  refresh() { return this.load([undefined]); }
  reload() { return this.view.loading ? Promise.resolve(false) : this.load([...this.history]); }
  next() {
    return this.view.loading || !this.view.nextCursor ? Promise.resolve(false) :
      this.load([...this.history, this.view.nextCursor]);
  }
  previous() {
    return this.view.loading || this.history.length < 2 ? Promise.resolve(false) :
      this.load(this.history.slice(0, -1));
  }
  dispose() { this.disposed = true; this.version++; this.current?.abort(); }
  private async load(history: (string | undefined)[]) {
    if (this.disposed) return false;
    const version = ++this.version;
    this.current?.abort();
    const controller = new AbortController();
    this.current = controller;
    this.publish({ ...this.view, loading: true, error: '' });
    try {
      const page = await requestWithTimeout(signal => this.loader(history[history.length - 1], signal),
        controller.signal, this.timeoutMs, 'Page response timed out. Try loading this page again.');
      if (this.disposed || version !== this.version) return false;
      if (!Array.isArray(page.items) || page.items.length > PAGE_SIZE ||
        (this.isItem && !page.items.every(this.isItem)) ||
        (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor ||
          page.nextCursor.length > 512 || history.includes(page.nextCursor))))
        throw new Error('Server returned an invalid cursor page');
      this.history = history;
      this.publish({ ...page, page: history.length, loading: false, error: '' });
      return true;
    } catch (e) {
      if (this.disposed || version !== this.version) return false;
      this.publish({ ...this.view, loading: false, error: e instanceof Error ? e.message : 'Unable to load this page' });
      return false;
    } finally {
      if (version === this.version) this.current = undefined;
    }
  }
}
