import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { once } from 'node:events';

interface GateState {
  matched: number; delivered: number; released: boolean;
  live: Set<ServerResponse>; entered: Promise<void>; enter(): void; wait: Promise<void>; release(): void;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

/** Test-only byte-preserving barrier; production providers and evidence are unchanged. */
export async function createMinedReceiptGateProxy(upstream: string) {
  let endpoint: URL;
  try {
    endpoint = new URL(upstream);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') throw new Error();
  } catch { throw new Error('Receipt gate upstream must use HTTP or HTTPS'); }
  const gates = new Map<string, GateState>(), handlers = new Set<Promise<void>>();
  const outgoing = new Set<ClientRequest>(), upstreamBodies = new Set<IncomingMessage>();
  let closing = false, closePromise: Promise<void> | undefined;

  function matchingGates(requestBytes: Buffer, responseBytes: Buffer, status: number) {
    const matched = new Set<GateState>();
    if (status < 200 || status >= 300) return matched;
    let calls: unknown, replies: unknown;
    try { calls = JSON.parse(requestBytes.toString('utf8')); replies = JSON.parse(responseBytes.toString('utf8')); }
    catch { return matched; } // Malformed bytes pass through without becoming fixture errors.
    if (Array.isArray(calls) !== Array.isArray(replies)) return matched;
    const requests = Array.isArray(calls) ? calls : [calls], responses = Array.isArray(replies) ? replies : [replies];
    for (const call of requests) {
      if (!object(call) || call.method !== 'eth_getTransactionReceipt' || !Object.hasOwn(call, 'id') ||
        !Array.isArray(call.params) || !hash(call.params[0])) continue;
      const gate = gates.get(call.params[0].toLowerCase());
      if (!gate || gate.released) continue;
      // Duplicate IDs cannot establish which request supplied a receipt. Never
      // infer correspondence from batch array order or gate ambiguous envelopes.
      if (requests.filter(item => object(item) && Object.hasOwn(item, 'id') && item.id === call.id).length !== 1) continue;
      const candidates = responses.filter(item => object(item) && Object.hasOwn(item, 'id') && item.id === call.id);
      if (candidates.length !== 1) continue;
      const reply = candidates[0] as Record<string, unknown>, receipt = reply.result;
      if (Object.hasOwn(reply, 'error') || !object(receipt) || receipt.status !== '0x1' ||
        !hash(receipt.transactionHash) || receipt.transactionHash.toLowerCase() !== call.params[0].toLowerCase()) continue;
      matched.add(gate);
    }
    return matched;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    let origin: ClientRequest | undefined, originBody: IncomingMessage | undefined;
    const held = new Set<GateState>();
    const disconnect = () => {
      for (const gate of held) gate.live.delete(res);
      if (!res.writableEnded) { origin?.destroy(); originBody?.destroy(); }
    };
    res.once('close', disconnect);
    try {
      if (closing) { req.destroy(); res.destroy(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      if (closing || res.destroyed) return;
      const upstreamReply = await new Promise<{ status: number; headers: IncomingMessage['headers']; bytes: Buffer }>((resolveReply, reject) => {
        let settled = false, timeout: ReturnType<typeof setTimeout> | undefined;
        const rejectFixed = () => {
          if (!settled) { settled = true; clearTimeout(timeout); reject(new Error('Receipt gate upstream exchange failed')); }
        };
        const transport = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
        origin = transport(endpoint, { method: req.method, headers: {
          'Content-Type': req.headers['content-type'] ?? 'application/json', 'Content-Length': body.length, 'Accept-Encoding': 'identity'
        } }, response => {
          originBody = response; upstreamBodies.add(response);
          const responseChunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => responseChunks.push(Buffer.from(chunk)));
          response.once('end', () => {
            if (!settled) { settled = true; clearTimeout(timeout);
              resolveReply({ status: response.statusCode ?? 502, headers: response.headers, bytes: Buffer.concat(responseChunks) }); }
          });
          response.once('error', rejectFixed); response.once('aborted', rejectFixed);
          response.once('close', () => { upstreamBodies.delete(response); if (!response.complete) rejectFixed(); });
        });
        outgoing.add(origin); origin.once('close', () => {
          outgoing.delete(origin!);
          if (closing || res.destroyed) rejectFixed();
        });
        origin.once('error', rejectFixed);
        timeout = setTimeout(() => { origin?.destroy(); originBody?.destroy(); rejectFixed(); }, 10000);
        origin.end(body);
      });
      if (closing || res.destroyed || res.writableEnded) return;
      for (const gate of matchingGates(body, upstreamReply.bytes, upstreamReply.status)) {
        held.add(gate); gate.matched++; gate.live.add(res); gate.enter();
      }
      // All matching retries share the release. A client timeout never consumes
      // the barrier or permits a subsequent successful receipt to bypass it.
      await Promise.all([...held].map(gate => gate.wait));
      if (closing || res.destroyed || res.writableEnded) return;
      res.once('finish', () => { for (const gate of held) gate.delivered++; });
      const headers = { ...upstreamReply.headers };
      for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']) delete headers[name];
      res.writeHead(upstreamReply.status, headers); res.end(upstreamReply.bytes);
    } catch {
      if (!closing && !res.destroyed && !res.writableEnded) {
        res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('Receipt gate upstream unavailable');
      }
    } finally {
      for (const gate of held) gate.live.delete(res);
    }
  }
  const server = createServer((req, res) => {
    const pending = handle(req, res); handlers.add(pending);
    void pending.finally(() => handlers.delete(pending)).catch(() => {});
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    hold(txHash: string) {
      if (closing) throw new Error('Receipt gate proxy is closing');
      if (!hash(txHash)) throw new Error('Receipt gate requires a transaction hash');
      const key = txHash.toLowerCase(), existing = gates.get(key);
      if (existing && !existing.released) throw new Error('Receipt gate is already armed for this transaction');
      let enter!: () => void, releaseWait!: () => void;
      const entered = new Promise<void>(resolveEntered => { enter = resolveEntered; });
      const wait = new Promise<void>(resolveRelease => { releaseWait = resolveRelease; });
      const gate: GateState = { matched: 0, delivered: 0, released: false, live: new Set(), entered, enter, wait,
        release() { if (!gate.released) { gate.released = true; releaseWait(); } } };
      gates.set(key, gate);
      return { entered, stats: () => ({ matched: gate.matched,
        live: [...gate.live].filter(response => !response.destroyed && !response.writableEnded).length,
        delivered: gate.delivered, released: gate.released }), release: gate.release };
    },
    close() {
      if (!closePromise) closePromise = (async () => {
        // Closing must suppress delivery before releasing any buffered success.
        closing = true;
        const closed = new Promise<void>(resolveClosed => server.close(() => resolveClosed()));
        server.closeAllConnections();
        for (const call of outgoing) call.destroy();
        for (const body of upstreamBodies) body.destroy();
        for (const gate of gates.values()) gate.release();
        const drained = (async () => {
          while (handlers.size) await Promise.allSettled([...handlers]);
          await closed;
        })();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([drained, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Receipt gate proxy cleanup timed out')), 5000);
          })]);
        } finally { clearTimeout(timer); }
      })();
      return closePromise;
    }
  };
}
