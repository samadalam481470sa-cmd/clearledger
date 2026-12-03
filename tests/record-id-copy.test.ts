import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  browserRecordIdWriter, initialRecordIdCopyState, RecordIdCopy, RecordIdCopyUnavailableError,
  RECORD_ID_COPY_MESSAGES, RECORD_ID_COPY_TIMEOUT_MS, type RecordIdCopyState
} from '../web/record-id-copy.ts';
import { PaymentReceiptSnapshot } from '../web/payment-history.tsx';
import type { PaymentRow } from '../web/dashboard.ts';

// Injected-writer and static-markup checks only. No browser clipboard, mounted
// receipt, selection event, permission prompt or layout is exercised here.
const payer = '0x' + 'a1'.repeat(20), paymentId = '0x' + 'b2'.repeat(32);
const id = payer + ':' + paymentId, otherId = '0x' + 'c3'.repeat(20) + ':' + paymentId;
const canary = 'PRIVATE_CLIPBOARD_PERMISSION_DETAIL';
const capturedAt = '2026-12-03T08:48:00.000Z';
const row: PaymentRow = {
  id, status: 'settled', tx_hash: '0x' + 'd4'.repeat(32), block_number: 42,
  created_at: '2026-12-03T08:47:00.000Z', error: null,
  payment: { payer, paymentId, payee: '0x' + 'e5'.repeat(20), token: '0x' + 'f6'.repeat(20),
    amount: '125000000', nonce: '0', deadline: '1800000000' }
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function within<T>(promise: Promise<T>, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded its test bound')), 1000);
    })]);
  } finally { clearTimeout(timer); }
}
const turn = () => new Promise<void>(done => setImmediate(done));
function receipt(value: PaymentRow = row) {
  return renderToStaticMarkup(React.createElement(PaymentReceiptSnapshot, {
    snapshot: { row: value, capturedAt }, onClose: () => {}
  }));
}
function copyButton(html: string) {
  const button = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
    .map(match => match[0]).find(value => value.includes('Copy record ID'));
  assert.ok(button, 'The receipt must expose an explicit copy button'); return button;
}
function recordField(html: string) {
  const input = [...html.matchAll(/<input\b[^>]*>/g)].map(match => match[0])
    .find(value => value.includes('value="' + id + '"'));
  assert.ok(input, 'The complete canonical stored record ID must remain visible'); return input;
}
async function withNavigator(value: unknown, run: () => unknown | Promise<unknown>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
  try { await run(); }
  finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
}

test('record ID copying invokes the exact writer synchronously and reports success only after resolution', async () => {
  const gate = deferred(), written: string[] = [], changes: RecordIdCopyState[] = [];
  let reentered: Promise<void> | undefined;
  const copy = new RecordIdCopy(id, value => { written.push(value); return gate.promise; }, state => {
    changes.push(state);
    if (state.phase === 'copying') reentered = copy.copy();
  });
  try {
    assert.equal(RECORD_ID_COPY_TIMEOUT_MS, 5000);
    assert.deepEqual(copy.state, initialRecordIdCopyState(id));
    const pending = copy.copy();
    assert.deepEqual(written, [id], 'The call must enter the writer before returning to retain the user gesture');
    assert.equal(copy.state.phase, 'copying');
    assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.copying);
    assert.equal(reentered, pending, 'Reentrant notification must share the same pending action');
    assert.equal(copy.copy(), pending, 'A second pending click must share the original local wait');
    assert.equal(written.length, 1);
    const exposed = copy.state; exposed.id = otherId; exposed.message = canary;
    changes[0].id = otherId; changes[0].message = canary;
    assert.equal(copy.state.id, id); assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.copying);
    gate.resolve(); await within(pending, 'Resolved clipboard write');
    assert.deepEqual(copy.state, { id, phase: 'copied', message: RECORD_ID_COPY_MESSAGES.copied });
    assert.equal(changes.at(-1)?.message, RECORD_ID_COPY_MESSAGES.copied);
  } finally { copy.dispose(); }
});

test('record ID copying rejects malformed or transformed identifiers before entering the writer', async () => {
  let writes = 0;
  for (const invalid of ['', id + '\n', ' ' + id, id.replace('0x', '0X'), id.toUpperCase(), id.slice(1), '<script>bad</script>']) {
    const copy = new RecordIdCopy(invalid, () => { writes++; }, () => {});
    try {
      await within(copy.copy(), 'Rejected record ID');
      assert.equal(copy.state.id, invalid);
      assert.equal(copy.state.phase, 'error');
      assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.invalid);
    } finally { copy.dispose(); }
  }
  assert.equal(writes, 0);
});

test('record ID copying rejects invalid response budgets before callbacks or writer access', () => {
  let writes = 0, changes = 0;
  for (const budget of [0, -1, 0.5, NaN, Infinity, 60001, Number.MAX_SAFE_INTEGER])
    assert.throws(() => new RecordIdCopy(id, () => { writes++; }, () => { changes++; }, budget), RangeError);
  assert.equal(writes, 0); assert.equal(changes, 0);
});

test('unavailable clipboard support produces fixed manual-copy guidance without private diagnostics', async () => {
  const copy = new RecordIdCopy(id, () => { throw new RecordIdCopyUnavailableError(); }, () => {});
  try {
    await within(copy.copy(), 'Unavailable clipboard');
    assert.equal(copy.state.phase, 'error'); assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.unavailable);
    assert.match(copy.state.message, /select|manual/i);
    assert.ok(!copy.state.message.includes(canary));
  } finally { copy.dispose(); }
});

test('a synchronous clipboard failure is redacted and an explicit retry can succeed', async () => {
  let writes = 0;
  const copy = new RecordIdCopy(id, () => { if (++writes === 1) throw new Error(canary); }, () => {});
  try {
    await within(copy.copy(), 'Synchronous clipboard refusal');
    assert.equal(copy.state.phase, 'error'); assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.failed);
    assert.ok(!JSON.stringify(copy.state).includes(canary));
    await within(copy.copy(), 'Explicit clipboard retry');
    assert.equal(writes, 2); assert.equal(copy.state.phase, 'copied');
  } finally { copy.dispose(); }
});

test('an asynchronous clipboard rejection uses a fixed failure message', async () => {
  const gate = deferred(), copy = new RecordIdCopy(id, () => gate.promise, () => {});
  try {
    const pending = copy.copy(); gate.reject(new Error(canary)); await within(pending, 'Clipboard rejection');
    assert.deepEqual(copy.state, { id, phase: 'error', message: RECORD_ID_COPY_MESSAGES.failed });
    assert.ok(!JSON.stringify(copy.state).includes(canary));
  } finally { copy.dispose(); }
});

test('a timed-out native write cannot later publish a success and explicitly may still finish', async () => {
  const gate = deferred(), changes: RecordIdCopyState[] = [];
  const copy = new RecordIdCopy(id, () => gate.promise, state => changes.push(state), 15);
  try {
    await within(copy.copy(), 'Clipboard local deadline');
    assert.deepEqual(copy.state, { id, phase: 'error', message: RECORD_ID_COPY_MESSAGES.timedOut });
    assert.match(copy.state.message, /may still finish/i); assert.match(copy.state.message, /select|manual/i);
    const count = changes.length;
    gate.resolve(); await turn();
    assert.equal(changes.length, count); assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.timedOut);
  } finally { copy.dispose(); }
});

test('a late rejection from a timed-out attempt cannot overwrite a successful retry or become unhandled', async () => {
  const original = deferred(), retry = deferred(); let writes = 0;
  const unhandled: unknown[] = [], receive = (value: unknown) => { unhandled.push(value); };
  process.on('unhandledRejection', receive);
  const copy = new RecordIdCopy(id, () => (++writes === 1 ? original.promise : retry.promise), () => {}, 15);
  try {
    await within(copy.copy(), 'Original local deadline');
    const pending = copy.copy(); retry.resolve(); await within(pending, 'Retry success');
    original.reject(new Error(canary)); await turn(); await turn();
    assert.equal(writes, 2); assert.equal(copy.state.phase, 'copied');
    assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.copied); assert.equal(unhandled.length, 0);
  } finally { copy.dispose(); process.off('unhandledRejection', receive); }
});

test('disposing a pending copy settles the local wait and suppresses stale completion after replacement', async () => {
  const gate = deferred(), oldChanges: RecordIdCopyState[] = [], newChanges: RecordIdCopyState[] = [];
  const old = new RecordIdCopy(id, () => gate.promise, state => oldChanges.push(state));
  const replacement = new RecordIdCopy(otherId, () => Promise.resolve(), state => newChanges.push(state));
  try {
    const pending = old.copy(); old.dispose(); const afterDispose = oldChanges.length;
    await within(pending, 'Disposed clipboard local wait');
    await within(replacement.copy(), 'Replacement record copy');
    gate.resolve(); await turn();
    assert.equal(oldChanges.length, afterDispose);
    assert.deepEqual(replacement.state, { id: otherId, phase: 'copied', message: RECORD_ID_COPY_MESSAGES.copied });
    assert.equal(newChanges.at(-1)?.id, otherId);
  } finally { old.dispose(); replacement.dispose(); }
});

test('an already disposed controller never enters the clipboard writer or publishes new state', async () => {
  let writes = 0, changes = 0;
  const copy = new RecordIdCopy(id, () => { writes++; }, () => { changes++; });
  copy.dispose(); const before = copy.state;
  await within(copy.copy(), 'Disposed copy invocation'); copy.dispose();
  assert.equal(writes, 0); assert.equal(changes, 0); assert.deepEqual(copy.state, before);
});

test('the browser adapter reports unsupported clipboard capability and preserves the native method receiver', async () => {
  for (const navigator of [undefined, {}, { clipboard: {} }]) await withNavigator(navigator, async () => {
    const copy = new RecordIdCopy(id, browserRecordIdWriter, () => {});
    try {
      await within(copy.copy(), 'Unsupported browser clipboard');
      assert.equal(copy.state.message, RECORD_ID_COPY_MESSAGES.unavailable);
    } finally { copy.dispose(); }
  });
  let actual = '';
  const clipboard = { writeText(value: string) { assert.equal(this, clipboard); actual = value; return Promise.resolve(); } };
  await withNavigator({ clipboard }, async () => {
    const copy = new RecordIdCopy(id, browserRecordIdWriter, () => {});
    try { const pending = copy.copy(); assert.equal(actual, id); await within(pending, 'Bound browser clipboard method'); }
    finally { copy.dispose(); }
  });
});

test('receipt markup offers a labelled readonly canonical ID and an explicit copy action without overview', () => {
  const html = receipt(), field = recordField(html), button = copyButton(html);
  assert.match(field, /readonly/i); assert.ok(!field.includes('disabled'));
  const fieldId = /\bid="([^"]+)"/.exec(field)?.[1]; assert.ok(fieldId);
  assert.ok(html.includes('for="' + fieldId + '"'));
  assert.match(button, /type="button"/); assert.ok(!button.includes('disabled'));
  assert.match(html, /role="status"/); assert.match(html, /aria-atomic="true"/);
  assert.match(html, /select|manual/i); assert.match(html, /Status may change/);
  assert.ok(!html.includes(RECORD_ID_COPY_MESSAGES.copied));
});

test('receipt copy markup keeps a nullable authorization ID and omits private record evidence', () => {
  const privateFields = ['PRIVATE_COPY_SIGNATURE', 'PRIVATE_COPY_RAW', 'PRIVATE_COPY_FINGERPRINT', 'PRIVATE_COPY_PAYLOAD'];
  const html = receipt({ ...row, payment: null, signature: privateFields[0], raw_tx: privateFields[1],
    fingerprint: privateFields[2], payload: privateFields[3] } as PaymentRow);
  recordField(html); assert.ok(!copyButton(html).includes('disabled'));
  assert.match(html, /Authorization unavailable/); assert.match(html, /Amount unavailable/);
  for (const value of privateFields) assert.ok(!html.includes(value));
});

test('invalid receipt IDs remain escaped visible text while automatic clipboard writing is disabled', () => {
  const bad = '<script>PRIVATE_ID</script>', html = receipt({ ...row, id: bad, payment: null });
  assert.match(copyButton(html), /disabled/);
  assert.ok(html.includes('&lt;script&gt;PRIVATE_ID&lt;/script&gt;'));
  assert.ok(!html.includes('<script>')); assert.match(html, /Verify this stored record ID/);
});

test('receipt rendering and controller construction do not inspect browser clipboard capability', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator'); let reads = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { reads++; throw new Error(canary); } });
  try {
    assert.throws(() => browserRecordIdWriter(id + '\n'), TypeError);
    assert.equal(reads, 0, 'Invalid direct browser-adapter input must not inspect clipboard capability');
    const copy = new RecordIdCopy(id, browserRecordIdWriter, () => {});
    try { recordField(receipt()); assert.equal(copy.state.phase, 'idle'); assert.equal(reads, 0); }
    finally { copy.dispose(); }
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
