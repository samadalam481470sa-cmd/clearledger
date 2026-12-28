# ClearLedger roadmap

Prioritize verified payment correctness and demonstrable engineering over source size.

## Verified baseline

Source `56d9604d5e0d38a5892cf286e25c813b8ac1c8e8` passed all 1,745 regular Linux tests (1,298 + 447) with zero failures, cancellations, skips or todos. All thirteen steps per shard and three aggregate gate steps passed. The successful titles retain all 1,741 prior cases and add four fixed-price confirmation and reconciliation controls. [Regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50515879542) · [Evidence and limits](STATUS.md#fixed-price-receipts-and-block-base-fees).

Source `761d1488851cce8ce3065116efa47ce0e7ac4b97` adds a fail-closed asset-totals guard for settled journal records that claim different block hashes at one height. The same-height case-insensitive control stays valid, and postings already flagged for review remain separately reportable. All 1,746 regular tests passed across both shards, with typecheck, build and source-count gate; the same source passed the standard 17-check Besu acceptance profile. This checks stored agreement, not canonical branch selection or reorganization repair. [Run and limits](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50876393126) · [Besu acceptance](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50876393087) · [Detailed evidence](STATUS.md#conflicting-settled-block-branches-in-asset-totals).

Source `4feb948` explicitly exercises both settled and review aggregate count overflow across two assets. The ten focused totals-view tests, strict typecheck and build passed locally; regular Linux CI passed all 1,748 tests (1,298 + 450), strict typecheck, build and source count. This protects the rendered count from numeric rounding; it is not mounted-browser evidence. [CI run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/51625798275) · [Detailed evidence](STATUS.md#dashboard-aggregate-payment-count-overflow).

On source `56d9604`, Besu CI passed all seventeen job steps, including all seventeen checks in the 300,276 ms acceptance scenario. Preflight verified the vendored tree before install and source count before generation and startup. Four forced crashes across five financial CLI lifetimes exercised original-reservation recovery. Reconciliation checked three journals without exceptions. Three observer processes added 2/1/0 events at checkpoints 31/49/50, and all four comparison processes exited normally. [Besu CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50515879519) · [Evidence and limits](STATUS.md#fixed-price-receipts-and-block-base-fees).

On source `5115d1e`, dedicated extended CI passed its actual-CLI/EVM case and all ten job steps. Two 7.5-minute minimum windows measured 485,580/487,056 ms, totaling 972,636 ms active, with twenty bursts/1,280 authenticated HTTP 200 responses per window. The 401-history cohort and sixteen frozen continuations survived restart; healing retained 403 journals, seventeen fresh pages, 1,209 audits and reconciliation 403/0 in 10,870 ms. Setup 641,903 ms, cooldown 60,156 ms and restart downtime 679 ms were excluded from active observation. The nominal rate remained 153.6 requests/minute; this extends duration without a throughput or availability SLO claim. [Extended CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49196529647) · [Measured limits](STATUS.md#longer-extended-receipt-outages).

On source `2503b03`, dedicated extended CI retained 401 historical settlements and 16 frozen journal continuations across abrupt actual-CLI restart. Windows of 324,955/324,956 ms measured 649,911 ms active, with 13 bursts/832 authenticated HTTP 200 responses each. All three capped 100-row overview/oldest-lookup controls passed. Healing produced 403 journals, 17 fresh pages, 1,209 audit events and reconciliation 403/0 in 11,587 ms. Setup of 708,091 ms, cooldown of 60,184 ms and restart downtime of 912 ms were excluded from active observation. The configured average is 153.6 history requests/minute, below the prior 192; history, cursor depth and burst size grew while outage minima stayed five minutes. [Extended CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48604791729) · [Evidence and limits](STATUS.md#extended-outage-with-401-historical-payments). Earlier 201-, 101- and 26-record measurements remain tied to their original sources in STATUS.

The actual batch CLI now has a separate native WAL snapshot control. After its first public record reads, independent parent writers commit a second-record review and observation while the same child remains paused. It retains both old snapshots; a fresh uninstrumented child sees both committed versions. An instrumented transaction-renewal negative control must fail the old-snapshot oracle. Both local cases and integrated strict typecheck passed; completed source-bound CI is recorded in [the snapshot evidence](STATUS.md#actual-batch-cli-snapshot-retention). This adds verification without a production behavior change or a joint-atomicity claim.

Explicit batch mode now compares one through ten unique full record IDs using one read snapshot per file, with ordered reports, all five outcome counts and complete-output-or-refusal behavior. Six new local controls, the existing comparison controls and integrated strict typecheck passed; completed regular and live Besu CI passed on reviewed source `a211d9a`. [Contract, evidence and limits](STATUS.md#bounded-saved-observation-comparison).

The live Besu driver preserves three actual single-record comparison processes for its two EOA journals and settled wallet journal, then compares all three in one additional batch process. Complete independent receipt-based oracles and unchanged database projections/write versions/mined nonce passed within the existing seventeen-check scenario. [Comparison acceptance procedure](docs/NETWORK.md#stored-journal-comparison-acceptance).

A new offline command compares one journaled payment against saved event observations, keeping payment status, recorded-block presence and the observer's boundary separate. It uses existing explicit database files in read-only snapshots and performs no RPC, signing, initialization or repair. Local command checks and completed regular CI passed; the same source passed Besu compatibility CI. Measurements and limits are recorded in [the comparison evidence](STATUS.md#read-only-journal-and-observation-comparison).

An actual RPC-CLI control now covers two already-journaled payments when a real development-chain reorganization removes the later transfer. The surviving control stays settled, the removed transfer enters review with its original evidence, and a controlled process crash/restart preserves that review through replay and another reconciliation. This exercises existing rules without journal reversal or automatic repair. All three file cases and strict typecheck passed locally; source `7f18adc` passed all 1,684 regular CI tests and the aggregate gate. [Verification and limits](STATUS.md#finalized-settlement-review-after-reorganization).

Reconciliation reports distinguish new flags from all outstanding reviews. Known local journal contradictions are reviewed before RPC, with the original evidence retained. Totals validate posting relationships, retained transfer fields, inclusion metadata and transaction hash uniqueness across posted journals. The dashboard supports cursor pages with bounded client waits, exact payment lookup and separate journaled settled/review volume. Independent overview and totals refreshes now have client deadlines and retain last-good data through stalled responses. Browser layout, mounted interaction and accessibility remain unverified under the existing origin denial.

A conservative cumulative-gas check now retains unresolved reservations or flags journaled settlements when reported receipt gas contradicts the snapshot’s one- and two-dimension accounting bound. It preserves original evidence and does not infer the active fork or independently authenticate the chain. [Verification and limits](STATUS.md#conservative-cumulative-gas-ceiling).

Fresh payment and journal cursors reject unsupported insertion maxima with fixed HTTP 400 errors while previously issued cursors retain their captured range. This preserves the ledger and does not add arbitrary 64-bit or mixed-nonpositive insertion support. [Boundary verification](STATUS.md#exact-pagination-range-boundaries).

The count is 654,965 nonblank source lines, comprising 32,053 application-area lines and 622,912 attributed Besu lines, including comments and tests. The application area includes the attributed signature-check adaptation. Historical measurements and earlier failures remain tied to their recorded revisions in [STATUS.md](STATUS.md) and [VALIDATION.md](docs/VALIDATION.md).

Dashboard static serving now completes directory requests with fixed 404 responses and reads regular files before sending success headers. Native HTTP controls preserve asset bytes/security headers and verify zero payment/RPC calls; generic filesystem failures use a fixed 500 diagnostic. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#dashboard-static-file-responses).

Oversized unfinished uploads now explicitly close after their fixed 422 response, permitting graceful listener close without client EOF. Native controls verify framing, byte boundaries, guards and socket closure before client cleanup; the existing reader and configured deadlines remain. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#oversized-upload-connection-closure).

The dedicated extended receipt-outage profile now requires two 7.5-minute minimum active windows, retaining 401 historical settlements, 16 frozen continuations and 64-response bursts every 25 seconds, with healing to 403 journals/reconciliation 403/0. Per-window observations and failed receipt lookups must exceed 440, with at least 18 history bursts and fresh post-boundary evidence. The normal 90-second/101-history profile and nominal extended rate of 153.6 GETs/minute remain. Local configuration guards and strict typecheck passed; completed regular and dedicated extended CI passed on source `5115d1e`; source-bound measurements are recorded in [the longer-outage evidence](STATUS.md#longer-extended-receipt-outages). Earlier five-minute/401-history results retain their recorded source revisions.

A controlled actual-CLI test now kills a test-instrumented writer immediately before SQLite finalization COMMIT, verifies its uncommitted journal/status/audit writes are invisible to a fresh reader, and requires exact rollback before autonomous normal restart. Local and reference Linux regular CI passed; Besu compatibility passed separately. [Evidence and limits](STATUS.md#actual-cli-finalization-commit-crash).

The explicit dashboard Reconcile response has a 60-second client deadline; timeout guidance explains that the server may still finish and no automatic resubmission occurs. The native HTTP control retains shutdown draining and proves a late review/audit commit survives reopen after disconnection. Reviewed source `afb8f74a5be7e36c24feccc57bdec718fbff2f1c` passed all 1,598 regular CI tests, typecheck, build, source count and the aggregate gate. Browser/mounted App interaction remains unverified. [Evidence and limits](STATUS.md#dashboard-reconciliation-response-deadline).

A bounded settlement-event observer now has its own durable database, atomic block checkpoints, canonical revalidation and exact no-write Store replay. Its actual CLI control indexes two outside-API settlements sharing one transaction, resumes after reopen and retains evidence when the canonical checkpoint changes. On source `a211d9a`, all 1,718 regular tests and all seventeen live Besu checks passed, including three normal observer processes. It does not repair journals or prove RPC completeness. [Procedure](docs/INDEXER.md) · [Evidence and limits](STATUS.md#durable-settlement-event-observer).

The network driver now adds three actual observer processes to compare the two EOA settlements and later wallet event, resume from durable checkpoints and retain all three events on a zero-new-event pass. Financial state and mined relayer nonce must stay unchanged. Local verification, all 1,645 regular CI tests and the 16-check live Besu scenario passed on source `c79d539`. [Procedure and limits](STATUS.md#besu-settlement-event-observer-acceptance).

A native actual-CLI observer control now replaces a block during its held genuine log response. The same process must reread the replacement header and refuse before append, retaining the exact prior checkpoint and nonempty financial ledger. Normal restart records the replacement branch's two same-transaction events once; a caught-up repeat adds nothing. This extends verification of existing consistency guards without journal repair or a production behavior change. All five file cases and strict typecheck passed locally; source `3587b1f` passed all 1,683 regular CI tests and the aggregate gate. [Evidence and limits](STATUS.md#actual-observer-cli-in-flight-block-replacement).

The actual one-shot observer CLI now has a separate native pre-COMMIT crash/restart control: independent read-only rollback evidence precedes normal restart, both same-transaction events recover once and a signed queued financial row remains unchanged. Both native cases and strict typecheck passed locally; source `c79d539` passed all 1,645 regular CI tests and the 16-check Besu compatibility scenario. [Procedure and limits](STATUS.md#actual-observer-cli-commit-crash).

The observer now has a native actual-CLI control over 140 confirmed block records and four genuine events across the 64-block pass boundary. A mid-pass HTTP 503 must retain the committed prefix, resume at the exact failed height after healing and recover the remaining observations once while preserving financial state. All three native cases and strict typecheck passed locally; source `13d376e` passed all 1,646 regular CI tests, build, count and the aggregate gate. The Besu workflow was not triggered by this native-test-only increment; its completed evidence remains at source `c79d539`. [Procedure and limits](STATUS.md#bounded-observer-history-outage-recovery).

Malformed request targets rejected by application URL parsing now receive a fixed HTTP 400 before service operations, while Host/Origin 403 precedence and valid routing remain. The prior outer fallback already completed these responses safely as 500. Native before/after verification, all nine new target cases, 15 existing shutdown/static checks and strict typecheck passed locally. Source `98556d5` passed all 1,655 regular CI tests and the 16-check Besu compatibility scenario. [Procedure and limits](STATUS.md#malformed-http-request-targets).

Stored receipts now expose an explicit Copy record ID action and selectable full canonical key, including when authorization or overview data is unavailable. Fixed manual fallback, a bounded local clipboard wait and receipt-scoped feedback preserve the distinction between copying and reading/settling a payment. All 15 new controller/render cases, 33 related controls, strict typecheck and the 38-module frontend build passed locally. Source `fba0867` passed all 1,670 regular CI tests and the aggregate gate; no new Besu or actual-browser clipboard result is claimed. Actual browser behavior remains unverified. [Procedure and limits](STATUS.md#receipt-record-id-copying).

The RPC CLI now validates and captures its four numeric settings before provider/network or financial filesystem activity, preserving numeric conversion semantics, defaults, positive-safe confirmations and port zero. All seven new controls, seven actual production CLI refusals and three existing CLI cases passed locally, along with strict typecheck, build and refreshed count. Source `d8cc6c8` passed all 1,677 regular CI tests and the 16-check Besu compatibility scenario; other startup failures retain their existing scope. [Procedure and limits](STATUS.md#early-rpc-numeric-configuration-validation).

The actual observer CLI now has a native HTTP 200 duplicate-log refusal/heal control using two genuine same-transaction settlements. It retains the clean committed prefix, refuses the affected block before append, then resumes at that exact height once; a caught-up repeat adds nothing and the signed financial ledger projection remains unchanged. All four CLI/EVM cases and strict typecheck passed locally. Source `a56ee53` passed all 1,678 regular CI tests, build, count and the aggregate gate. This extends adversarial verification of existing guards without a production behavior change; the Besu and extended-outage results retain their earlier source revisions. [Procedure and limits](STATUS.md#actual-observer-cli-duplicate-log-refusal).

The authenticated API quota now measures its existing 240-request/60-second fixed window with monotonic elapsed time. Three new native HTTP clock controls reproduce the former backward/forward wall-clock failures and pass with exact capacity/expiry boundaries and unchanged guard/health behavior; 27 related controls and strict typecheck also passed locally. Source `b770153` passed all 1,681 regular CI tests and the 16-check Besu compatibility scenario. Financial timestamps and the process-local quota scope remain unchanged. [Verification and limits](STATUS.md#monotonic-http-quota-windows).

The actual RPC CLI now has a native in-flight receipt reorganization control: hold a genuine successful receipt, replace its containing block while the same process remains alive, retain the original reservation and queued nonce priority after contradiction, then recover on the replacement branch. Both CLI reorganization cases and strict typecheck passed locally; source `149bce7` passed all 1,682 regular CI tests, build, count and the aggregate gate. The Besu and extended-outage results retain their earlier source revisions. This tests existing guards without a production policy change and distinguishes discarded-branch inclusion from final-branch accounting. [Scope and limits](STATUS.md#actual-cli-in-flight-receipt-reorganization).

The Besu workflow now has its own committed-snapshot and source-count preflight, including manual dispatch, before key generation or Docker startup. It retains the existing seventeen acceptance checks and job budget. Local committed-tree/count checks and independent review passed; actual CI evidence is recorded in [the preflight results](STATUS.md#independent-besu-provenance-preflight).

Dashboard receipt snapshots identify missing recorded transaction and block values alongside the stored payment status. Server-rendered controls cover failed and review records with missing inclusion metadata and preserve numeric block zero. [Verification and limits](STATUS.md#receipt-labels-for-missing-stored-evidence).

Payment history and journal pagination expose the committed page number through a status region. Server-rendered checks cover latest and historical states during loading and after a page load. [Verification and limits](STATUS.md#pagination-status-for-assistive-technology).

Payment history receipt actions carry their full stored record keys in their accessible names. Server-rendered checks distinguish payers sharing a payment ID, including a row with unavailable authorization. [Verification and limits](STATUS.md#receipt-action-names-for-assistive-technology).

The settlement observer samples confirmation depth again before each block append. If a target loses depth while its logs are read, the pass retains prior commits and a retry can resume at the same block. [Verification and limits](STATUS.md#observer-confirmation-depth-before-append).

The offline journal comparison CLI reports stdout write failures with a fixed diagnostic and exit code 1. A native test closes the output reader in help, single-record and batch modes and checks both databases. [Verification and limits](STATUS.md#saved-comparison-stdout-failure).

Posted totals verify that the saved payer and payment ID match the stored record key. An identity disagreement clears the full totals report without changing the ledger. [Verification and limits](STATUS.md#posted-payment-identity-in-totals).

Fresh payment acceptance rejects malformed latest-block timestamps and compares the signed deadline against an exact seven-day window. The HTTP controls preserve signed retry and conflict behavior during overlapping requests. [Verification and limits](STATUS.md#payment-acceptance-head-timestamp).

Multi-confirmation settlement rechecks depth and canonical inclusion before resolving the reservation. A depth loss or target replacement preserves nonce priority until a later tick receives coherent evidence. [Verification and limits](STATUS.md#payment-confirmation-depth-refresh).

Confirmation and reconciliation check a reported block base fee against the signed fixed price for legacy and access-list transactions. Contradictory fees preserve a pending reservation or flag an already journaled payment for review. [Verification and limits](STATUS.md#fixed-price-receipts-and-block-base-fees).

## Next increments

1. Extend the verified 401-payment history and two-window receipt-outage case toward larger datasets, longer outages, sustained load and soak validation with explicit observation boundaries.
2. Extend the bounded EOA and contract-wallet quorum scenarios to other failure timings, malicious peers, arbitrary partitions and independent-host failures.
3. Consider reviewed token-metadata governance beyond the configured display registry. Unconfigured assets retain exact base units.
4. Extend the bounded event observer and explicit ten-record saved comparison toward longer histories, sustained operation and independently evidenced history completeness.
5. Design journal reversal/rebuild for reorganization recovery while preserving the audit trail and original evidence.
6. Verify dashboard interaction and accessibility after browser access becomes available.

## Further application work

- Replace the legacy development EVM with a maintained runner and review remaining dependency findings. [Dependency record](docs/DEPENDENCIES.md).
- Verify wallet-specific integrations and policy rotation beyond the generic ERC-1271 checker, including multisignature, ERC-6492 and ERC-4337 behavior.
- Add durable jobs and a distributed relayer lease before supporting multiple workers or databases sharing a signer.
- Add controlled fee replacement and stuck-nonce resolution with an audit trail.
- Introduce signer interfaces for KMS/HSM integration.
- Design explicit migration procedures for legacy unbound ledgers and intentional relayer changes.
- Demonstrate delayed role changes and multisignature governance.
- Model issuance/redemption accounting and reserve attestations as explicit simulations.
- Add telemetry, broader failure injection and measured load results.
- Extend local payment/journal checks to independently evidenced chain completeness, coherent omissions and controlled repair.

## Publication and maintenance

- Publish reviewed increments only to the existing public [ClearLedger repository](https://github.com/samadalam481470sa-cmd/clearledger), repository ID `1432932875`.
- Preserve concurrent changes and use the expected branch head when publishing.
- Exclude keys, tokens, databases, dependency installs, generated output and scratch data.
- Record completed CI outcomes against their exact source revisions.
- Keep the verified Besu container digest and workflow/toolchain references pinned, and review upgrades against the relevant verification workflows.
- Keep source counts reproducible and application/upstream attribution separate.
- Use unfunded development networks and ephemeral test accounts within the task’s file and credential boundaries.

No paid infrastructure, real financial accounts, customer data, production keys, or funded-mainnet deployment is authorized.

Shutdown ordering, crash/restart, rollback recovery and bounded quorum results establish their documented scenarios. Force-kill graceful handling, arbitrary hardware or filesystem failure, production operation and independent failure domains remain open boundaries. [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md).

Source `97e3013` validates the overview response before the dashboard stores and renders it. The new validator test and existing dashboard controls passed locally; regular Linux CI passed all 1,749 tests (1,299 + 450), both build shards and the aggregate gate. Invalid overview data keeps the last valid view and produces a retryable refresh error. This does not claim mounted-browser coverage. [CI run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/51640213381) · [Evidence and limits](STATUS.md#malformed-dashboard-overview-responses).


## Dashboard page-item validation follow-up

Cursor pagination validates each payment or journal row before committing a server page into dashboard state. Malformed rows leave the current page and cursor available for retry. The local focused dashboard suite, typecheck and build passed. Public CI exposed and resolved an omitted import and then a two-line stale source-count report; the corrected public CI run passed 1,750 tests (1,300 + 450), strict typecheck, build, source-count and aggregate gates; browser rendering and live malicious-response integration remain unverified. [Evidence and limitations](STATUS.md#malformed-paginated-dashboard-rows).


## Authorization payload validation in dashboard rows

Shared payment-row response validation now enforces canonical uint256 and address/payment-ID syntax before the dashboard formats authorization fields. Locally, 27 dashboard tests, strict typecheck, build and source-count pass; exact public CI for this change is pending. This remains a data-shape guard rather than signature/chain verification or mounted-browser evidence. [Evidence and limits](STATUS.md#dashboard-authorization-validation-before-amount-formatting).


## Payment authorization parsing guard

Dashboard row validation now validates payment ID, address and decimal uint256 content before formatting data. Local regression cases cover trailing junk, leading zeroes, exponent notation, negative and overflowing values. Public CI passed 1,751 tests, typecheck and build; its source-count gate exposed a stale two-line report, now corrected with final CI passed 1,751/1,751 tests (1,301 + 450), strict typecheck, both builds, exact count and aggregate gate. The guard does not verify cryptographic authorization or chain inclusion. [Evidence and limits](STATUS.md#dashboard-authorization-validation-before-amount-formatting).


## Journal page integrity checks

Journal pagination validates identifier widths, account addresses, bounded canonical amount strings and safe block numbers before UI formatting. The focused suite, typecheck, build and source count pass locally; public CI passed 1,752 tests (1,302 + 450), both typechecks/builds/source-count gates and the aggregate verify job. This does not validate chain canonicality or tamper-proof storage. [Evidence and limits](STATUS.md#journal-response-validation-before-amount-formatting).


## Bounded amount formatting

The shared display formatter bounds and validates decimal base-unit strings before `BigInt` conversion. It accepts 256 digits to preserve the 255-decimal metadata case; payment/journal rows and aggregate totals have their own narrower bounds. Focused tests pass locally, and public CI run `52248216575` passed 1,753 tests, builds, typechecks, exact source-count gates and aggregate verification. This does not bound network response bodies. [Evidence and limits](STATUS.md#bounded-dashboard-base-unit-formatting).

## Dashboard block-hash validation

The runtime overview guard requires a present block hash to be a 32-byte hexadecimal value. A focused malformed-hash regression and strict typecheck passed locally. The source commit’s first CI run failed only the stale source-count gate after both test shards, typecheck and build passed; the exact-count follow-up passed all 1,753 tests, both build/type/count shards and aggregate verification. The documentation follow-up run also passed. This validates shape only, not canonical-chain evidence or mounted-browser behavior. [Source](https://github.com/samadalam481470sa-cmd/clearledger/commit/b8a67db036b30b817e7692e8e8c21cf1edacd630) · [CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/52262780150) · [Evidence and limits](STATUS.md#dashboard-overview-block-hash-validation).

## Dashboard payment transaction-hash validation

A payment row's non-null transaction hash must be exactly 32-byte hexadecimal text before it is retained for rendering. The malformed-hash regression and strict typecheck passed locally. Public CI passed 1,753 tests (1,303 + 450), both build/typecheck/source-count shards, and the aggregate gate; the source-count report is 32,264 original + 622,912 attributed Besu = 655,176. This is shape validation, not chain-inclusion evidence. [Source](https://github.com/samadalam481470sa-cmd/clearledger/commit/a08a190ffcafb8dec20ab07c1dbe0cb5b4a4e6f1) · [CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/52271122622) · [Evidence and limits](STATUS.md#dashboard-payment-transaction-hash-shape).

## Dashboard payment-row lifecycle checks

The dashboard rejects queued rows with transaction/block evidence, broadcast rows missing a valid transaction hash or incorrectly carrying a block number, and settled rows lacking transaction or block evidence. The focused dashboard test file, strict typecheck and public CI (1,753 tests; both build, source-count and aggregate gates) passed. This is response consistency checking, not canonical-chain proof. [Source](https://github.com/samadalam481470sa-cmd/clearledger/commit/f7875192602cf25b9ea238bd9092a74826871672) · [CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/52280780864) · [Evidence and limits](STATUS.md#dashboard-payment-row-state-consistency).

## Dashboard failed and review row evidence

The dashboard additionally rejects failed payments carrying a block number and review rows lacking a transaction hash; settled rows are accepted with the required transaction/block evidence. The focused dashboard file (29/29) and strict typecheck pass locally. Public CI run 52290221124 passed 1,753 tests (1,303 + 450), both pinned toolchain/npm/typecheck/build/source-count shards, and aggregate verification; source count is 32,278 original + 622,912 attributed Besu = 655,190. This is response consistency validation, not chain-receipt or canonicality proof. [Source](https://github.com/samadalam481470sa-cmd/clearledger/commit/9efdb996dee85d6072ef4f657332ba7c1cd7b1a9) · [CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/52290221124) · [Evidence and limits](STATUS.md#dashboard-failedreview-row-evidence).

## Dashboard payment-row identifier validation

Payment row IDs must match the persisted lowercase payer-address and bytes32 payment-ID key shape, including integrity-error rows without decoded authorization. The dashboard suite (29/29) and strict typecheck pass locally. Public CI run 52299951459 passed 1,753 tests (1,303 + 450), both typecheck/build/source-count shards and the aggregate gate; exact count is 32,283 original + 622,912 attributed Besu = 655,195. This checks key shape, not signatures or chain inclusion. [Source](https://github.com/samadalam481470sa-cmd/clearledger/commit/e821a0279717ae94c058bbda2a2ad3e70d976b86) · [CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/52299951459) · [Evidence and limits](STATUS.md#dashboard-row-identifier-validation).
