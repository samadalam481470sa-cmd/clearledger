import { isPaymentLookupId } from './payment-lookup.ts';

export const RECORD_ID_COPY_TIMEOUT_MS = 5000;
export const RECORD_ID_COPY_MESSAGES = Object.freeze({
  copying: 'Copying record ID…',
  copied: 'Record ID copied.',
  invalid: 'This record ID is not a canonical lookup ID. Verify stored payment history.',
  unavailable: 'Clipboard access is unavailable. Select the full record ID and copy it manually.',
  failed: 'The record ID could not be copied. Select the full record ID and copy it manually.',
  timedOut: 'The copy request timed out and may still finish. Select the current record ID and copy it manually.'
});

export interface RecordIdCopyState {
  id: string;
  phase: 'idle' | 'copying' | 'copied' | 'error';
  message: string;
}
export type RecordIdWriter = (id: string) => void | PromiseLike<void>;

export class RecordIdCopyUnavailableError extends Error {
  constructor() { super('Clipboard access is unavailable'); }
}

/** Capability access and the native write happen only inside the user's click. */
export function browserRecordIdWriter(id: string): Promise<void> {
  if (!isPaymentLookupId(id)) throw new TypeError(RECORD_ID_COPY_MESSAGES.invalid);
  if (typeof navigator === 'undefined') throw new RecordIdCopyUnavailableError();
  const clipboard = navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') throw new RecordIdCopyUnavailableError();
  return clipboard.writeText(id);
}

export function initialRecordIdCopyState(id: string): RecordIdCopyState {
  return { id, phase: isPaymentLookupId(id) ? 'idle' : 'error',
    message: isPaymentLookupId(id) ? '' : RECORD_ID_COPY_MESSAGES.invalid };
}

interface Attempt {
  promise: Promise<void>;
  resolve(): void;
  timer?: ReturnType<typeof setTimeout>;
}

/** One immutable receipt target. Disposing suppresses UI results, not native clipboard writes. */
export class RecordIdCopy {
  private view: RecordIdCopyState;
  private attempt: Attempt | undefined;
  private disposed = false;

  constructor(readonly id: string, private readonly writeText: RecordIdWriter,
    private readonly onChange: (state: RecordIdCopyState) => void,
    private readonly timeoutMs = RECORD_ID_COPY_TIMEOUT_MS) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
      throw new RangeError('Record ID copy timeout must be an integer from 1 to 60000');
    this.view = initialRecordIdCopyState(id);
  }

  get state(): RecordIdCopyState { return { ...this.view }; }

  private publish(phase: RecordIdCopyState['phase'], message: string) {
    this.view = { id: this.id, phase, message };
    this.onChange({ ...this.view });
  }

  copy(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.attempt) return this.attempt.promise;
    if (!isPaymentLookupId(this.id)) {
      this.publish('error', RECORD_ID_COPY_MESSAGES.invalid);
      return Promise.resolve();
    }
    let resolve!: () => void;
    const attempt: Attempt = { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
    this.attempt = attempt;
    this.publish('copying', RECORD_ID_COPY_MESSAGES.copying);
    // A consumer may synchronously dispose or repeat the action while notified.
    if (this.disposed || this.attempt !== attempt) return attempt.promise;
    const finish = (phase: RecordIdCopyState['phase'], message: string) => {
      if (this.disposed || this.attempt !== attempt) return;
      clearTimeout(attempt.timer);
      this.attempt = undefined;
      this.publish(phase, message);
      attempt.resolve();
    };
    attempt.timer = setTimeout(() => finish('error', RECORD_ID_COPY_MESSAGES.timedOut), this.timeoutMs);
    try {
      // Do not defer writeText into a microtask: browser activation belongs to this click.
      const pending = this.writeText(this.id);
      Promise.resolve(pending).then(() => finish('copied', RECORD_ID_COPY_MESSAGES.copied), error =>
        finish('error', error instanceof RecordIdCopyUnavailableError
          ? RECORD_ID_COPY_MESSAGES.unavailable : RECORD_ID_COPY_MESSAGES.failed));
    } catch (error) {
      finish('error', error instanceof RecordIdCopyUnavailableError
        ? RECORD_ID_COPY_MESSAGES.unavailable : RECORD_ID_COPY_MESSAGES.failed);
    }
    return attempt.promise;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.attempt) {
      clearTimeout(this.attempt.timer);
      const attempt = this.attempt;
      this.attempt = undefined;
      attempt.resolve();
    }
  }
}
