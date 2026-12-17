import { useEffect, useId, useRef, useState } from 'react';
import { formatAssetAmount, type AssetContext, type Overview, type PaymentRow } from './dashboard.ts';
import { isPaymentLookupId, type PaymentLookupState } from './payment-lookup.ts';
import { browserRecordIdWriter, initialRecordIdCopyState, RecordIdCopy } from './record-id-copy.ts';

const short = (value?: string | null) => value ? value.slice(0, 8) + '…' + value.slice(-6) : 'Pending';
const invalidAuthorization = 'Stored payment data is invalid; verify the original authorization';
type HistoryContext = AssetContext & Partial<Pick<Overview, 'payer' | 'payee'>>;

export interface ReceiptSnapshot { row: PaymentRow; capturedAt: string }

export function PaymentLookupPanel({ state, enabled, onInput, onFind, onClear }: {
  state: PaymentLookupState; enabled: boolean; onInput: (value: string) => void;
  onFind: () => void; onClear: () => void;
}) {
  return <section className="panel payment-lookup" aria-labelledby="payment-lookup-title">
    <div className="panel-heading"><div><h2 id="payment-lookup-title">Find a payment by ID</h2>
      <p>Read a stored record even while chain details cannot refresh.</p></div><span className="tag">STORED RECORD</span></div>
    <form className="lookup-form" onSubmit={event => { event.preventDefault(); onFind(); }}>
      <div className="lookup-field"><label htmlFor="lookup-record-id">Payment record ID</label>
        <input id="lookup-record-id" className="mono" value={state.id} onChange={event => onInput(event.target.value)}
          disabled={!enabled} placeholder="0x…:0x…" autoCapitalize="none" autoComplete="off" spellCheck={false}
          aria-describedby="lookup-help lookup-status"
          aria-invalid={state.phase === 'error' && !isPaymentLookupId(state.id) ? true : undefined}/>
      </div>
      <button className="primary" type="submit" disabled={!enabled || state.phase === 'loading' || !state.id}>
        {state.phase === 'loading' ? 'Finding…' : 'Find payment'}</button>
      <button className="secondary" type="button" onClick={onClear}
        disabled={!enabled || (!state.id && state.phase === 'idle')}>Clear</button>
    </form>
    <p id="lookup-help" className="lookup-note">Use the full lowercase payer-address:payment-ID record ID from a receipt or signed submission.</p>
    <div id="lookup-status" className="lookup-message" role={state.phase === 'error' ? 'alert' : 'status'} aria-atomic="true">
      {state.phase === 'loading' && <p>Reading local payment history…</p>}
      {state.phase === 'found' && <p>Stored record found. Its receipt was opened from this lookup. Find the ID again for a fresh snapshot.</p>}
      {state.phase === 'error' && <p>{state.error}</p>}
      {state.phase === 'not-found' && <><p>{state.error}</p>
        <p>An in-flight acceptance may still commit. Keep the original signed instruction and check this ID again.</p></>}
    </div>
  </section>;
}

/** A missing authorization never borrows an amount or route from other records. */
export function PaymentHistoryRow({ row, overview, onOpen }: {
  row: PaymentRow; overview: HistoryContext; onOpen: () => void;
}) {
  const payment = row.payment;
  const amount = payment ? formatAssetAmount(payment.amount, payment.token, overview) : null;
  const isDemo = overview.mode === 'demo' && Boolean(overview.token);
  return <tr>
    <td>{payment ? <strong className="mono" title={row.id}>{short(payment.paymentId)}</strong> : <>
      <strong>Authorization unavailable</strong>
      <small className="mono">{row.id}</small>
      <small role="alert" className="error">{invalidAuthorization}</small>
      <small className="mono">{row.tx_hash ?? 'No recorded transaction'}</small>
    </>}<small>{new Date(row.created_at).toLocaleString()}</small></td>
    <td>{payment ? <>
      <strong>{isDemo && overview.payer === payment.payer ? 'Treasury' : short(payment.payer)} <span className="muted">→</span> {isDemo && overview.payee === payment.payee ? 'Merchant' : short(payment.payee)}</strong>
      <small className="mono">{short(payment.payer)} → {short(payment.payee)}</small>
    </> : <strong>Route unavailable</strong>}</td>
    <td className="amount">{amount && payment ? <>
      <span className="exact-amount">{amount.value}</span> <small>{amount.unit}</small>
      <small className="mono" title={payment.token}>{short(payment.token)}</small>
    </> : <><span className="exact-amount">Amount unavailable</span><small>Token unavailable</small></>}</td>
    <td><span className={'status ' + row.status}><i/>{row.status}</span></td>
    <td className="mono">{row.block_number ?? '—'}</td>
    <td><button type="button" className="text-button" aria-label={`Receipt for record ${row.id}`} onClick={onOpen}>Receipt ↗</button></td>
  </tr>;
}

/** Render stored row metadata even when the original authorization is unavailable. */
export function PaymentReceiptSnapshot({ snapshot, overview, onClose }: {
  snapshot: ReceiptSnapshot; overview?: AssetContext | null; onClose: () => void;
}) {
  const { row, capturedAt } = snapshot;
  const payment = row.payment;
  const amount = payment ? formatAssetAmount(payment.amount, payment.token, overview) : null;
  const details = [
    ['Asset', payment?.token ?? 'Token unavailable'],
    ['Payment ID', payment?.paymentId ?? 'Authorization unavailable'], ['Payer', payment?.payer ?? 'Route unavailable'],
    ['Payee', payment?.payee ?? 'Route unavailable'], ['Transaction', row.tx_hash ?? 'No recorded transaction'],
    ['Block', String(row.block_number ?? 'No recorded block')], ['Authorization nonce', payment?.nonce ?? 'Authorization unavailable']
  ];
  return <div className="overlay"><section className="modal receipt" role="dialog" aria-modal="true" aria-labelledby="receipt-title">
    <button className="close" aria-label="Close receipt" onClick={onClose}>×</button>
    <div className="eyebrow">PAYMENT RECEIPT SNAPSHOT</div>
    <h2 id="receipt-title" className="exact-amount">{amount ? <>{amount.value} <small>{amount.unit}</small></> : 'Amount unavailable'}</h2>
    <span className={'status ' + row.status}><i/>{row.status}</span>
    {!payment && <p role="alert" className="error">{invalidAuthorization}</p>}
    <ReceiptRecordId key={row.id + '\n' + capturedAt} id={row.id}/>
    <dl>{details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mono">{value}</dd></div>)}</dl>
    {row.error && <p className="error">{row.error}</p>}
    <p className="hint">Snapshot opened {new Date(capturedAt).toLocaleString()}. Status may change; find this ID again or refresh payment history and reopen to see the latest record. Reconcile checks recorded blocks against the chain.</p>
  </section></div>;
}

/** A fresh receipt target owns its feedback; replaced or closed receipts dispose it. */
function ReceiptRecordId({ id }: { id: string }) {
  const fieldId = useId(), helpId = fieldId + '-help', statusId = fieldId + '-status';
  const [state, setState] = useState(() => initialRecordIdCopyState(id));
  const controller = useRef<RecordIdCopy | null>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.dispose(); controller.current = null;
    };
  }, []);
  const valid = isPaymentLookupId(id);
  function copy() {
    if (!controller.current) controller.current = new RecordIdCopy(id, browserRecordIdWriter,
      next => { if (active.current) setState(next); });
    void controller.current.copy();
  }
  return <div className="receipt-record-id">
    <label htmlFor={fieldId}>Record ID</label>
    <div className="receipt-record-id-controls">
      <input id={fieldId} className="mono" value={id} readOnly spellCheck={false} autoCapitalize="none" autoComplete="off"
        aria-describedby={helpId + ' ' + statusId} onFocus={event => event.currentTarget.select()}/>
      <button className="secondary" type="button" onClick={copy} disabled={!valid || state.phase === 'copying'}
        aria-describedby={statusId}>{state.phase === 'copying' ? 'Copying…' : 'Copy record ID'}</button>
    </div>
    <p id={helpId}>{valid
      ? 'Select the full ID and copy it manually if needed. Paste it into Find a payment by ID.'
      : 'Verify this stored record ID before using exact lookup.'}</p>
    <p id={statusId} role={state.phase === 'error' ? 'alert' : 'status'} aria-atomic="true">{state.message}</p>
  </div>;
}
