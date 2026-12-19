import { isDeepStrictEqual } from 'node:util';
import { getBigInt, isHexString, keccak256, makeError, Transaction, type Interface, type JsonRpcProvider, type Wallet, type TypedDataDomain, type TransactionReceipt, type Block } from 'ethers';
import { digest, domain, paymentKey, paymentSchema, submissionSchema, type Payment } from './payment.ts';
import { computeReceiptLogsBloom } from './receipt-bloom.ts';
import { Store, type RecordRow } from './store.ts';

// A fresh daily-spend slot can cost 17,100 gas more than an update (EIP-2200/2929).
const DAILY_SPEND_GAS_ALLOWANCE = 20_000n;
const EMPTY_LOGS_BLOOM = '0x' + '00'.repeat(256);

function hasConsistentLogsBloomShape(receipt: TransactionReceipt): boolean {
  const { logs, logsBloom } = receipt;
  return Array.isArray(logs) && isHexString(logsBloom, 256) &&
    (logsBloom === EMPTY_LOGS_BLOOM) === (logs.length === 0);
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}
function sameHash(actual: unknown, expected: string): boolean {
  return isHash(actual) && actual.toLowerCase() === expected.toLowerCase();
}
function uniqueTransactionIndex(block: Block, hash: string): number | undefined {
  const transactions = block.transactions;
  if (!Array.isArray(transactions)) return;
  let index: number | undefined;
  for (const [position, transactionHash] of transactions.entries()) {
    if (!sameHash(transactionHash, hash)) continue;
    if (index !== undefined) return; // A repeated hash contradicts the block's claimed membership.
    index = position;
  }
  return index;
}
function hasValidBlockGasBudget(block: Block): boolean {
  const { gasUsed, gasLimit } = block;
  return typeof gasUsed === 'bigint' && typeof gasLimit === 'bigint' && gasUsed > 0n && gasUsed <= gasLimit;
}
function matchesCanonicalBlock(receipt: TransactionReceipt, block: Block): boolean {
  if (block.number !== receipt.blockNumber || !sameHash(block.hash, receipt.blockHash) ||
    !hasValidBlockTimestamp(block) || !Number.isSafeInteger(receipt.index) || receipt.index < 0) return false;
  // The snapshot's 2D accounting charges receipts for both dimensions while
  // block gas meters their maximum. Keep a conservative bound without fork inference.
  return uniqueTransactionIndex(block, receipt.hash) === receipt.index && hasValidBlockGasBudget(block) &&
    typeof receipt.cumulativeGasUsed === 'bigint' && receipt.cumulativeGasUsed <= 2n * block.gasUsed;
}
// Reverts may be mined after expiry; both outcomes still need a valid block timestamp.
function hasValidBlockTimestamp(block: Block): boolean {
  return Number.isSafeInteger(block.timestamp) && block.timestamp >= 0;
}
function blockMeetsDeadline(block: Block, deadline: string): boolean {
  return hasValidBlockTimestamp(block) && BigInt(block.timestamp) <= BigInt(deadline);
}

function blockGasPriceEvidence(receipt: TransactionReceipt, block: Block | null, transaction: Transaction):
  'matching' | 'inconsistent' | 'unavailable' {
  if (block === null) return 'unavailable';
  const { baseFeePerGas } = block;
  if (baseFeePerGas == null) return transaction.type === 2 ? 'unavailable' : 'matching';
  if (typeof baseFeePerGas !== 'bigint' || baseFeePerGas < 0n) return 'inconsistent';
  if (transaction.type !== 2) {
    const { gasPrice } = transaction;
    return gasPrice !== null && gasPrice >= baseFeePerGas ? 'matching' : 'inconsistent';
  }
  const { maxFeePerGas, maxPriorityFeePerGas } = transaction;
  if (maxFeePerGas === null || maxPriorityFeePerGas === null || baseFeePerGas > maxFeePerGas) return 'inconsistent';
  const uncappedPrice = baseFeePerGas + maxPriorityFeePerGas;
  const expectedPrice = uncappedPrice < maxFeePerGas ? uncappedPrice : maxFeePerGas;
  return receipt.gasPrice === expectedPrice ? 'matching' : 'inconsistent';
}

interface ReconciliationResult { checked: number; exceptions: string[]; outstandingReviews: number; at: string }
export class ReconciliationEvidenceUnavailable extends Error {}
export class ReconciliationReceiptUnavailable extends ReconciliationEvidenceUnavailable {}

export class PaymentService {
  readonly signingDomain: TypedDataDomain;
  private running = false;
  private reconciling?: Promise<ReconciliationResult>;
  constructor(readonly store: Store, readonly provider: JsonRpcProvider,
    readonly relayer: Wallet, readonly router: any, readonly chainId: number,
    readonly routerAddress: string, readonly confirmations = 1) {
    if (!Number.isSafeInteger(confirmations) || confirmations < 1) throw new Error('Invalid confirmation count');
    this.router = router.connect(relayer);
    this.signingDomain = domain(chainId, routerAddress);
  }

  async accept(body: unknown) {
    const { payment, signature } = submissionSchema.parse(body);
    // The router performs the same EOA/ERC-1271 check used during execution,
    // including its own caller context for contract-wallet validation.
    if (await this.router.isValidPaymentSignature.staticCall(payment, signature) !== true)
      throw new Error('Signature does not authorize this payment');
    const hash = digest(payment, this.signingDomain);
    const id = paymentKey(payment);
    if (!this.store.get(id)) {
      try {
        const block = await this.provider.getBlock('latest');
        if (!block) throw new Error('Chain unavailable');
        if (!hasValidBlockTimestamp(block)) throw makeError('Latest block timestamp is invalid', 'BAD_DATA',
          { value: '[redacted block timestamp]' });
        const latestTimestamp = BigInt(block.timestamp), deadline = BigInt(payment.deadline);
        if (deadline < latestTimestamp) throw new Error('Authorization expired');
        if (deadline > latestTimestamp + 7n * 86_400n) throw new Error('Deadline exceeds seven days');
      } catch (error) {
        // Another request can commit this key while the block lookup is pending.
        if (!this.store.get(id)) throw error;
      }
    }
    return this.store.accept(payment, hash, signature);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const pending = this.store.pending();
      const reservedQueued = pending.some(row => row.status === 'queued' &&
        (row.raw_tx !== null || row.tx_hash !== null));
      for (const row of pending) {
        // One process and one relayer. A pending broadcast blocks subsequent nonce allocation.
        if (row.status === 'queued') {
          if (reservedQueued) throw new Error('Queued payment contains transaction reservation data; inspect durable state');
          await this.prepare(row);
        }
        const current = this.store.get(row.id)!;
        if (current.status === 'broadcast') {
          try { await this.confirm(current); }
          catch { break; } // Unavailable evidence or changed storage stops this pass.
          if (this.store.get(row.id)!.status === 'broadcast') break;
        }
      }
    } finally { this.running = false; }
  }

  private storedPayment(row: RecordRow): Payment | undefined {
    let p: Payment | undefined;
    try {
      if (typeof row.payload === 'string') {
        const raw = JSON.parse(row.payload) as Record<keyof Payment, unknown>;
        const parsed = submissionSchema.safeParse({ payment: raw, signature: row.signature });
        if (parsed.success && paymentKey(parsed.data.payment) === row.id &&
          (Object.keys(parsed.data.payment) as (keyof Payment)[])
            .every(field => raw[field] === parsed.data.payment[field])) p = parsed.data.payment;
      }
    } catch { /* Keep parser/schema details and stored private fields out of diagnostics. */ }
    // Keep hashing and configuration failures separate from invalid stored evidence.
    if (!p || !isHash(row.fingerprint) || !sameHash(row.fingerprint, digest(p, this.signingDomain))) return;
    return p;
  }

  private assertPreparationRowUnchanged(row: RecordRow) {
    if (!this.paymentRowMatchesSnapshot(row))
      throw new Error('Stored queued payment changed during preparation; retry');
  }

  private async prepare(row: RecordRow) {
    this.assertPreparationRowUnchanged(row);
    const p = this.storedPayment(row);
    if (!p) {
      this.store.setStatus(row.id, 'failed',
        'Stored queued authorization is invalid; verify the original authorization and chain history');
      return;
    }
    try {
      await this.router.settle.staticCall(p, row.signature);
    } catch (e: any) {
      // ethers can report CALL_EXCEPTION for ambiguous RPC failures. Require
      // a hex selector and complete ABI words before committing a rejection.
      const data = e.data;
      if (e.code !== 'CALL_EXCEPTION' || typeof data !== 'string' ||
        data.length < 10 || (data.length - 10) % 64 !== 0 ||
        !/^0x[0-9a-fA-F]+(?![\s\S])/.test(data)) throw e;
      this.assertPreparationRowUnchanged(row);
      this.store.setStatus(row.id, 'failed', e.shortMessage ?? 'Contract rejected payment');
      return;
    }
    this.assertPreparationRowUnchanged(row);
    const request = await this.router.settle.populateTransaction(p, row.signature);
    this.assertPreparationRowUnchanged(row);
    const complete = await this.relayer.populateTransaction(request);
    this.assertPreparationRowUnchanged(row);
    const estimate = getBigInt(complete.gasLimit ?? 0n);
    const feeCap = complete.maxFeePerGas ?? complete.gasPrice;
    if (estimate <= 0n || feeCap == null) throw new Error('Settlement gas budget is unavailable');
    const maxGasPrice = getBigInt(feeCap);
    if (maxGasPrice < 0n) throw new Error('Settlement gas budget is unavailable');
    const [head, balance] = await Promise.all([
      this.provider.getBlock('latest'),
      maxGasPrice > 0n ? this.provider.getBalance(this.relayer.address, 'pending') : null
    ]);
    this.assertPreparationRowUnchanged(row);
    if (!head || typeof head.gasLimit !== 'bigint') throw new Error('Settlement gas budget is unavailable');
    const affordable = balance === null ? head.gasLimit : balance / maxGasPrice;
    const ceiling = affordable < head.gasLimit ? affordable : head.gasLimit;
    const gasLimit = estimate + DAILY_SPEND_GAS_ALLOWANCE;
    if (ceiling < gasLimit) throw new Error('Settlement gas budget is unavailable');
    const raw = await this.relayer.signTransaction({ ...complete, gasLimit });
    this.assertPreparationRowUnchanged(row);
    // Persist BEFORE sending. Restart can retransmit exactly the same signed transaction.
    this.store.broadcast(row.id, raw, keccak256(raw));
  }

  private storedSettlementTransaction(row: RecordRow, p: Payment): Transaction | undefined {
    if (!Number.isSafeInteger(this.chainId) || this.chainId < 1 || !isHash(row.tx_hash) ||
      typeof row.raw_tx !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(row.raw_tx) ||
      !sameHash(keccak256(row.raw_tx), row.tx_hash)) return;
    try {
      const transaction = Transaction.from(row.raw_tx);
      // Ordinary signed calls only: blob/delegation envelopes have additional
      // effects that are not part of the persisted payment authorization.
      if ([0, 1, 2].includes(transaction.type!) && transaction.isSigned() &&
        transaction.chainId === BigInt(this.chainId) &&
        transaction.from?.toLowerCase() === this.relayer.address.toLowerCase() &&
        transaction.to?.toLowerCase() === this.routerAddress.toLowerCase() && transaction.value === 0n &&
        transaction.data.toLowerCase() === this.router.interface.encodeFunctionData('settle', [p, row.signature]).toLowerCase())
        return transaction;
    } catch { /* An unreadable signed transaction cannot resolve the reservation. */ }
  }

  private receiptMatchesSettlementCall(receipt: TransactionReceipt, transaction: Transaction): boolean {
    const { type, from, to, contractAddress, blobGasUsed, blobGasPrice,
      gasUsed, cumulativeGasUsed, gasPrice, index } = receipt;
    const { maxFeePerGas, maxPriorityFeePerGas, gasPrice: signedGasPrice } = transaction;
    return type === transaction.type && contractAddress == null &&
      blobGasUsed == null && blobGasPrice == null &&
      typeof gasPrice === 'bigint' && gasPrice >= 0n &&
      (type === 2 ? maxFeePerGas !== null && maxPriorityFeePerGas !== null &&
        gasPrice >= maxPriorityFeePerGas && gasPrice <= maxFeePerGas : gasPrice === signedGasPrice) &&
      typeof from === 'string' && from.toLowerCase() === this.relayer.address.toLowerCase() &&
      typeof to === 'string' && to.toLowerCase() === this.routerAddress.toLowerCase() &&
      typeof gasUsed === 'bigint' && gasUsed > 0n && gasUsed <= transaction.gasLimit &&
      typeof cumulativeGasUsed === 'bigint' &&
      (index === 0 ? cumulativeGasUsed === gasUsed : cumulativeGasUsed > gasUsed);
  }

  private paymentRowMatchesSnapshot(row: RecordRow): boolean {
    const current = this.store.get(row.id);
    return current !== undefined && isDeepStrictEqual(current, row);
  }

  private assertConfirmationRowUnchanged(row: RecordRow) {
    if (!this.paymentRowMatchesSnapshot(row))
      throw new Error('Stored transaction reservation changed during confirmation; retry');
  }

  private async confirm(row: RecordRow) {
    if (!isHash(row.tx_hash)) return;
    let receipt = await this.provider.getTransactionReceipt(row.tx_hash);
    this.assertConfirmationRowUnchanged(row);
    // A receipt cannot resolve a reservation whose stored intent and signed bytes disagree.
    const p = this.storedPayment(row);
    const transaction = p && this.storedSettlementTransaction(row, p);
    if (!p || !transaction) return;
    if (!receipt) {
      try { await this.provider.broadcastTransaction(row.raw_tx!); }
      catch { /* already known, connection loss, or uncertain outcome: inspect hash */ }
      this.assertConfirmationRowUnchanged(row);
      receipt = await this.provider.getTransactionReceipt(row.tx_hash);
      this.assertConfirmationRowUnchanged(row);
    }
    // Inconsistent RPC evidence cannot consume a durable reservation or release
    // its nonce priority. Both success and revert decisions need the same
    // transaction identity, canonical inclusion, and configured depth checks.
    if (!receipt || !sameHash(receipt.hash, row.tx_hash) || !this.receiptMatchesSettlementCall(receipt, transaction) ||
      !Number.isSafeInteger(receipt.index) || receipt.index < 0 ||
      !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 ||
      !isHash(receipt.blockHash) || (receipt.status !== 0 && receipt.status !== 1) ||
      !hasConsistentLogsBloomShape(receipt)) return;
    // A reverted top-level execution cannot leave receipt logs.
    if (receipt.status === 0 && receipt.logs.length !== 0) return;
    const hasDepth = (head: number) => Number.isSafeInteger(head) && head >= receipt.blockNumber &&
      head - receipt.blockNumber >= this.confirmations - 1;
    const matchesBlock = (block: Block | null) => !!block &&
      matchesCanonicalBlock(receipt, block) && blockGasPriceEvidence(receipt, block, transaction) === 'matching' &&
      (receipt.status === 0 || blockMeetsDeadline(block, p.deadline));
    const latest = await this.provider.getBlockNumber();
    this.assertConfirmationRowUnchanged(row);
    if (!hasDepth(latest)) return;
    const canonical = await this.provider.getBlock(receipt.blockNumber);
    this.assertConfirmationRowUnchanged(row);
    if (!matchesBlock(canonical)) return;
    const evidence = receipt.status === 0 ? 'reverted' : this.settlementEvidence(p, receipt);
    if (evidence === 'inconsistent' ||
      (evidence !== 'reverted' && computeReceiptLogsBloom(receipt.logs) !== receipt.logsBloom.toLowerCase())) return;
    if (this.confirmations > 1) {
      // A descendant can roll back while the receipt's own block stays canonical.
      const freshHead = await this.provider.getBlockNumber();
      this.assertConfirmationRowUnchanged(row);
      if (!hasDepth(freshHead)) return;
      // Keep canonical inclusion as the last chain check before deciding.
      const refreshedBlock = await this.provider.getBlock(receipt.blockNumber);
      this.assertConfirmationRowUnchanged(row);
      if (!matchesBlock(refreshedBlock)) return;
    }
    if (evidence === 'reverted') {
      this.store.setStatus(row.id, 'failed', 'Transaction reverted on chain');
      return;
    }
    if (evidence === 'missing') {
      this.store.setStatus(row.id, 'review', 'Receipt does not contain the expected settlement event');
      return;
    }
    this.store.finalize(row.id, receipt.blockNumber, receipt.blockHash);
  }

  private settlementEvidence(p: Payment, receipt: TransactionReceipt): 'matching' | 'inconsistent' | 'missing' {
    const logs = receipt.logs;
    if (!Array.isArray(logs)) return 'missing';
    const abi: Interface = this.router.interface;
    const expected = abi.encodeEventLog('PaymentSettled', [p.paymentId, p.payer, p.payee, p.token, p.amount, p.nonce]);
    const [eventTopic, paymentIdTopic, payerTopic] = expected.topics;
    let found = false;
    for (const [position, log] of logs.entries()) {
      if (typeof log?.address !== 'string' || log.address.toLowerCase() !== this.routerAddress.toLowerCase() ||
        !Array.isArray(log.topics) || !sameHash(log.topics[0], eventTopic) ||
        !sameHash(log.topics[1], paymentIdTopic) || !sameHash(log.topics[2], payerTopic)) continue;
      // Compare the full ABI encoding because decoding can accept trailing bytes or topics.
      if (log.topics.length !== expected.topics.length ||
        !expected.topics.every((topic, index) => sameHash(log.topics[index], topic)) ||
        typeof log.data !== 'string' || log.data.toLowerCase() !== expected.data) return 'inconsistent';
      // The reserved call emits one matching event, with provenance from its receipt.
      const transactionIndex = receipt.index;
      if (found || !Number.isSafeInteger(log.index) || log.index < 0 ||
        log.transactionIndex !== transactionIndex ||
        (transactionIndex !== undefined && (!Number.isSafeInteger(transactionIndex) || transactionIndex < 0)) ||
        !sameHash(log.transactionHash, receipt.hash) ||
        !Number.isSafeInteger(log.blockNumber) || log.blockNumber < 0 ||
        log.blockNumber !== receipt.blockNumber || !sameHash(log.blockHash, receipt.blockHash))
        return 'inconsistent';
      // Two entries in one receipt cannot claim the settlement's block log index.
      if (logs.some((other, otherPosition) => otherPosition !== position && other?.index === log.index))
        return 'inconsistent';
      found = true;
    }
    return found ? 'matching' : 'missing';
  }

  reconcile(): Promise<ReconciliationResult> {
    if (!this.reconciling) {
      // Assign before scanning so even synchronous provider/Store reentry joins
      // this pass. Only this pass may clear its in-flight slot; no result is cached.
      const run: Promise<ReconciliationResult> = Promise.resolve()
        .then(() => this.scanReconciliation())
        .finally(() => { if (this.reconciling === run) this.reconciling = undefined; });
      this.reconciling = run;
    }
    return this.reconciling.then(result => ({ ...result, exceptions: [...result.exceptions] }));
  }

  private journalMatchesSettlement(row: RecordRow, p: Payment): boolean {
    const journal = this.store.journal(row.id);
    return !!journal && journal.payment_id === row.id && journal.token === p.token &&
      journal.debit_account === p.payer && journal.credit_account === p.payee &&
      journal.amount === p.amount && journal.tx_hash === row.tx_hash &&
      journal.block_number === row.block_number && journal.block_hash === row.block_hash;
  }

  private assertReconciliationRowUnchanged(row: RecordRow) {
    if (!this.paymentRowMatchesSnapshot(row))
      throw new ReconciliationEvidenceUnavailable('Stored settlement changed during reconciliation; retry');
  }

  private async scanReconciliation(): Promise<ReconciliationResult> {
    let checked = 0;
    const exceptions: string[] = [];
    let cursor: string | undefined;
    do {
      // Materialize each page before RPC awaits and status changes. The cursor
      // freezes insertion range; a fresh reconciliation starts a fresh scan.
      const page = this.store.pagePayments({ status: 'settled', limit: 100, cursor });
      for (const row of page.items) {
        checked++;
        this.assertReconciliationRowUnchanged(row);
        const p = this.storedPayment(row);
        const transaction = p && this.storedSettlementTransaction(row, p);
        const txHash = row.tx_hash;
        let matches = false;
        if (p && transaction && isHash(txHash) && isHash(row.block_hash) &&
          Number.isSafeInteger(row.block_number) && row.block_number! >= 0 &&
          this.journalMatchesSettlement(row, p)) {
          // RPC errors abort the scan; unavailable transport is not evidence of corruption.
          const receipt = await this.provider.getTransactionReceipt(txHash);
          this.assertReconciliationRowUnchanged(row);
          const block = await this.provider.getBlock(row.block_number!);
          this.assertReconciliationRowUnchanged(row);
          // Read the projection after the RPC awaits, and retain it unchanged on review.
          const journalMatches = this.journalMatchesSettlement(row, p);
          // A block consistent with the recorded settlement leaves a missing receipt inconclusive.
          if (receipt === null && journalMatches && block &&
            block.number === row.block_number && sameHash(block.hash, row.block_hash) &&
            uniqueTransactionIndex(block, txHash) !== undefined && hasValidBlockGasBudget(block) &&
            blockMeetsDeadline(block, p.deadline))
            throw new ReconciliationReceiptUnavailable('Receipt unavailable for transaction listed in the canonical block');
          matches = journalMatches && !!receipt && receipt.status === 1 && hasConsistentLogsBloomShape(receipt) &&
            sameHash(receipt.hash, txHash) &&
            this.receiptMatchesSettlementCall(receipt, transaction) && receipt.blockNumber === row.block_number &&
            sameHash(receipt.blockHash, row.block_hash) &&
            Number.isSafeInteger(receipt.index) && receipt.index >= 0 &&
            (block === null || (matchesCanonicalBlock(receipt, block) && blockMeetsDeadline(block, p.deadline))) &&
            this.settlementEvidence(p, receipt) === 'matching' &&
            computeReceiptLogsBloom(receipt.logs) === receipt.logsBloom.toLowerCase();
          if (matches && receipt) {
            const feeEvidence = blockGasPriceEvidence(receipt, block, transaction);
            if (feeEvidence === 'unavailable')
              throw new ReconciliationEvidenceUnavailable(block === null
                ? 'Canonical block unavailable for matching settlement receipt'
                : 'Canonical block base fee unavailable for matching settlement receipt');
            matches = feeEvidence === 'matching';
          }
        }
        if (!matches) {
          exceptions.push(row.id);
          const error = !p
            ? 'Stored settlement authorization is inconsistent; verify the original authorization and chain history'
            : !transaction
              ? 'Stored settlement transaction is inconsistent; verify the original transaction and chain history'
              : 'Recorded settlement no longer matches canonical receipt and journal';
          this.store.setStatus(row.id, 'review', error);
        }
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return { checked, exceptions, outstandingReviews: this.store.reviewCount(), at: new Date().toISOString() };
  }

  publicRow(row: RecordRow) {
    const safe = { id: row.id, status: row.status, tx_hash: row.tx_hash,
      block_number: row.block_number, block_hash: row.block_hash, error: row.error,
      created_at: row.created_at, updated_at: row.updated_at };
    try {
      if (typeof row.payload === 'string') {
        const parsed = paymentSchema.safeParse(JSON.parse(row.payload));
        if (parsed.success && paymentKey(parsed.data) === row.id)
          return { ...safe, payment: parsed.data };
      }
    } catch { /* A history read must not echo or repair invalid persisted payloads. */ }
    return { ...safe, payment: null,
      integrityError: 'Stored payment data is invalid; verify the original authorization' };
  }
}



