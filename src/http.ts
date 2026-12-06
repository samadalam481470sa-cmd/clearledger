import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { z, ZodError } from 'zod';
import { Conflict, JournalIntegrityError, PaginationError } from './store.ts';
import { ReconciliationEvidenceUnavailable, type PaymentService } from './service.ts';
import { activeAssetMetadata } from './assets.ts';
import { paymentSchema } from './payment.ts';
import { type AssetMetadata } from '../shared/asset-metadata.ts';

interface HttpOptions {
  service: PaymentService; apiKey: string; port: number; mode: 'demo' | 'rpc';
  demoPayment?: (amount: string, paymentId?: string) => Promise<{ payment: unknown; replay?: boolean }>;
  demoInfo?: Record<string, unknown>;
  assetMetadata?: AssetMetadata[];
}
const demoPaymentId = paymentSchema.shape.paymentId.optional();
const paginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
  status: z.enum(['queued', 'broadcast', 'settled', 'failed', 'review']).optional()
}).strict();
function json(res: ServerResponse, status: number, data: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
class RequestBodyTooLarge extends Error {
  constructor() { super('Request body exceeds 32 KiB'); }
}
async function body(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32768) throw new RequestBodyTooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new SyntaxError('Invalid JSON request body');
    throw error;
  }
}
function authenticated(req: IncomingMessage, key: string) {
  const actual = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from('Bearer ' + key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function makeServer(options: HttpOptions) {
  const { service, apiKey, mode } = options;
  const demoToken = mode === 'demo' ? options.demoInfo?.token as string | undefined : undefined;
  const assetMetadata = options.assetMetadata !== undefined || demoToken !== undefined ?
    activeAssetMetadata(options.assetMetadata ?? [], service.chainId, demoToken) : [];
  const rate = new Map<string, { started: number; count: number }>();
  const active = new Set<Promise<void>>();
  let draining = false, drained: Promise<void> | undefined;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    const host = req.headers.host ?? '';
    const actualPort = (server.address() as any)?.port;
    const hosts = ['127.0.0.1:' + actualPort, 'localhost:' + actualPort];
    if (!hosts.includes(host)) { json(res, 403, { error: 'Unrecognized host' }); return; }
    if (req.headers.origin && !hosts.some(h => req.headers.origin === 'http://' + h)) {
      json(res, 403, { error: 'Cross-origin request rejected' }); return;
    }
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://' + host); }
    catch { json(res, 400, { error: 'Invalid request target' }); return; }
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        await service.provider.getBlockNumber();
        json(res, 200, { status: 'ok', mode }); return;
      }
      // Demo only: ephemeral token is delivered to same-origin local dashboard.
      if (req.method === 'GET' && url.pathname === '/api/bootstrap' && mode === 'demo') {
        json(res, 200, { apiKey, ...options.demoInfo }); return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (!authenticated(req, apiKey)) { json(res, 401, { error: 'Bearer token required' }); return; }
        const client = req.socket.remoteAddress ?? 'local';
        // Quota windows measure elapsed time, independent of wall-clock corrections.
        const now = performance.now(), old = rate.get(client);
        const counter = !old || now - old.started >= 60000 ? { started: now, count: 0 } : old;
        rate.set(client, counter);
        if (++counter.count > 240) { json(res, 429, { error: 'Rate limit exceeded' }); return; }
        if (req.method === 'GET' && url.pathname === '/api/overview') {
          const block = await service.provider.getBlock('latest');
          const payments = service.store.list().map(r => service.publicRow(r));
          json(res, 200, { mode, chainId: service.chainId, router: service.routerAddress,
            domain: service.signingDomain, block: block ? { number: block.number, hash: block.hash, timestamp: block.timestamp } : null,
            payments, journals: service.store.journals(100), audit: service.store.events(),
            confirmations: service.confirmations, ...options.demoInfo, assetMetadata }); return;
        }
        if (req.method === 'GET' && (url.pathname === '/api/payments' || url.pathname === '/api/journals')) {
          const parameters = [...url.searchParams];
          if (new Set(parameters.map(([key]) => key)).size !== parameters.length)
            throw new PaginationError('Duplicate query parameter');
          const query = paginationQuery.parse(Object.fromEntries(parameters));
          if (url.pathname === '/api/journals') {
            if (query.status !== undefined) throw new PaginationError('Journal pages do not support a status filter');
            json(res, 200, service.store.pageJournals(query));
          } else {
            const page = service.store.pagePayments(query);
            json(res, 200, { ...page, items: page.items.map(row => service.publicRow(row)) });
          }
          return;
        }
        if (req.method === 'GET' && url.pathname.startsWith('/api/payments/')) {
          if ([...url.searchParams].length) throw new PaginationError('Payment lookup does not accept query parameters');
          let recordId: string;
          try { recordId = decodeURIComponent(url.pathname.slice('/api/payments/'.length)); }
          catch { throw new PaginationError('Invalid payment identifier'); }
          if (!/^0x[0-9a-f]{40}:0x[0-9a-f]{64}(?![\s\S])/.test(recordId))
            throw new PaginationError('Invalid payment identifier');
          const row = service.store.get(recordId);
          if (!row) { json(res, 404, { error: 'Payment not found' }); return; }
          json(res, 200, service.publicRow(row)); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/totals') {
          try {
            json(res, 200, { assets: service.store.assetTotals() });
          } catch (error) {
            if (!(error instanceof JournalIntegrityError)) throw error;
            json(res, 200, { assets: null, integrityError: 'Stored journal data is invalid; totals are unavailable' });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/payments') {
          const result = await service.accept(await body(req));
          json(res, result.replay ? 200 : 202, { replay: result.replay, payment: service.publicRow(result.row) }); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/reconcile') {
          json(res, 200, await service.reconcile()); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/demo/payment' && options.demoPayment) {
          const input = await body(req);
          if (typeof input?.amount !== 'string' || !/^[0-9]{1,7}(\.[0-9]{1,6})?$/.test(input.amount))
            throw new Error('Enter a decimal amount with at most six decimal places');
          const result = await options.demoPayment(input.amount, demoPaymentId.parse(input.paymentId));
          json(res, result.replay ? 200 : 202, result); return;
        }
        json(res, 404, { error: 'Route not found' }); return;
      }
      if (req.method !== 'GET') { json(res, 405, { error: 'Method not allowed' }); return; }
      const path = resolve('dist', '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (!path.startsWith(resolve('dist') + '/') && !path.startsWith(resolve('dist') + '\\')) {
        json(res, 404, { error: 'Not found' }); return;
      }
      let content: Buffer;
      try {
        if (!statSync(path).isFile()) { json(res, 404, { error: 'Not found' }); return; }
        // Finish filesystem work before committing headers so errors still get a complete JSON response.
        content = readFileSync(path);
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
        const missing = code === 'ENOENT' || code === 'ENOTDIR';
        json(res, missing ? 404 : 500, { error: missing
          ? 'Build the dashboard with npm run build' : 'Dashboard asset unavailable' });
        return;
      }
      const type: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
      res.writeHead(200, { 'Content-Type': type[extname(path)] ?? 'application/octet-stream' });
      res.end(content);
    } catch (e: any) {
      // An incomplete rejected upload cannot be reused as a keep-alive connection.
      if (e instanceof RequestBodyTooLarge) res.setHeader('Connection', 'close');
      const status = e instanceof Conflict ? 409 : e instanceof ZodError || e instanceof SyntaxError || e instanceof PaginationError ? 400 :
        e.code === 'ERR_SQLITE_ERROR' ? 500 :
        e instanceof ReconciliationEvidenceUnavailable ||
        e.code === 'NETWORK_ERROR' || e.code === 'SERVER_ERROR' || e.code === 'TIMEOUT' || e.code === 'BAD_DATA' ? 503 : 422;
      json(res, status, { error: status === 500 ? 'Storage operation failed; check payment history before retrying' :
        status === 503 ? 'Upstream RPC unavailable; check payment history before retrying' :
        e instanceof ZodError ? 'Invalid payment payload' : (e.shortMessage ?? e.message ?? 'Request failed').slice(0, 300) });
    }
  };
  const server = createServer((req, res) => {
    if (draining) {
      res.setHeader('Connection', 'close');
      json(res, 503, { error: 'Service is shutting down' }); return;
    }
    // Socket closure does not cancel an async handler waiting on RPC. Track the
    // operation itself so SQLite stays open until its last possible write.
    let resolveOperation!: () => void;
    let rejectOperation!: (reason: unknown) => void;
    // Register before handler entry: its synchronous prefix may request draining.
    const operation = new Promise<void>((resolve, reject) => {
      resolveOperation = resolve; rejectOperation = reject;
    });
    active.add(operation);
    void operation.finally(() => active.delete(operation)).catch(() => {
      if (!res.headersSent && !res.destroyed && !res.writableEnded)
        json(res, 500, { error: 'Request failed' });
    });
    void handle(req, res).then(resolveOperation, rejectOperation);
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return Object.assign(server, {
    drainRequests() {
      draining = true;
      return drained ??= Promise.allSettled([...active]).then(() => undefined);
    }
  });
}

