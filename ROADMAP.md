# ClearLedger roadmap

Prioritize verified payment correctness and demonstrable engineering over source size.

## Verified baseline

Source `3587b1f1c5d60d67d0fc2ff047d2b0199ac3f481` passed all 1,683 regular Linux tests across two native Node shards (850 + 833), zero failures or skips. Both jobs passed all 13 steps, including upstream verification, fresh install, pinned toolchain, strict typecheck, build and count; `verify` passed all three steps. The complete successful-title multiset retained all 1,682 prior records with duplicate counts and added the actual-CLI observer in-flight block replacement control. That new case retained the exact canonical prefix before restart, recovered two replacement-branch events once and preserved the signed financial ledger through four natural CLI lifetimes. Existing payment, default receipt-outage, quota-clock, observer and dashboard controls also passed. [Regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48614750066) · [Evidence and limits](STATUS.md#actual-observer-cli-in-flight-block-replacement).

Source `b770153` passed all 16 existing Besu acceptance checks and all 15 job steps in a 387,156 ms compatibility scenario. Three normal observer processes added 2/1/0 events and retained the three known EOA/wallet payments with checkpoints 29/47/47, exact receipt/journal provenance and unchanged financial projections/mined nonce around each pass. The last pass added zero blocks/events. Four financial fault kills/five lifetimes, finalization rollback recovery, wallet recovery/revocation and reconciliation 3/0 passed; financial four-node agreement at height 47 preceded the last observer passes. Clock adjustments use separate native HTTP controls; observer crash/batching/reorganization cases use native EVM fixtures. Parent-provider survival, manual wallet phases, one host, physical WAL flush, power loss and arbitrary timings remain limits. [Besu CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47608308136) · [Evidence and limits](STATUS.md#monotonic-http-quota-windows).

On source `2503b03`, dedicated extended CI retained 401 historical settlements and 16 frozen journal continuations across abrupt actual-CLI restart. Windows of 324,955/324,956 ms measured 649,911 ms active, with 13 bursts/832 authenticated HTTP 200 responses each. All three capped 100-row overview/oldest-lookup controls passed. Healing produced 403 journals, 17 fresh pages, 1,209 audit events and reconciliation 403/0 in 11,587 ms. Setup of 708,091 ms, cooldown of 60,184 ms and restart downtime of 912 ms were excluded from active observation. The configured average is 153.6 history requests/minute, below the prior 192; history, cursor depth and burst size grew while outage minima stayed five minutes. [Extended CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48604791729) · [Evidence and limits](STATUS.md#extended-outage-with-401-historical-payments). Earlier 201-, 101- and 26-record measurements remain tied to their original sources in STATUS.

Reconciliation reports distinguish new flags from all outstanding reviews. Known local journal contradictions are reviewed before RPC, with the original evidence retained. Totals validate posting relationships, retained transfer fields, inclusion metadata and transaction hash uniqueness across posted journals. The dashboard supports cursor pages with bounded client waits, exact payment lookup and separate journaled settled/review volume. Independent overview and totals refreshes now have client deadlines and retain last-good data through stalled responses. Browser layout, mounted interaction and accessibility remain unverified under the existing origin denial.

A conservative cumulative-gas check now retains unresolved reservations or flags journaled settlements when reported receipt gas contradicts the snapshot’s one- and two-dimension accounting bound. It preserves original evidence and does not infer the active fork or independently authenticate the chain. [Verification and limits](STATUS.md#conservative-cumulative-gas-ceiling).

Fresh payment and journal cursors reject unsupported insertion maxima with fixed HTTP 400 errors while previously issued cursors retain their captured range. This preserves the ledger and does not add arbitrary 64-bit or mixed-nonpositive insertion support. [Boundary verification](STATUS.md#exact-pagination-range-boundaries).

The count is 652,668 nonblank source lines, comprising 29,756 application-area lines and 622,912 attributed Besu lines, including comments and tests. The application area includes the attributed signature-check adaptation. Historical measurements and earlier failures remain tied to their recorded revisions in [STATUS.md](STATUS.md) and [VALIDATION.md](docs/VALIDATION.md).

Dashboard static serving now completes directory requests with fixed 404 responses and reads regular files before sending success headers. Native HTTP controls preserve asset bytes/security headers and verify zero payment/RPC calls; generic filesystem failures use a fixed 500 diagnostic. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#dashboard-static-file-responses).

Oversized unfinished uploads now explicitly close after their fixed 422 response, permitting graceful listener close without client EOF. Native controls verify framing, byte boundaries, guards and socket closure before client cleanup; the existing reader and configured deadlines remain. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#oversized-upload-connection-closure).

The dedicated extended receipt-outage profile now requires 401 historical settlements, 16 frozen continuations and 64-response bursts every 25 seconds, with healing to 403 journals/reconciliation 403/0. It increases history from 201 to 401 and doubles cursor coverage and burst size while reducing the nominal average to 153.6 GETs/minute; both five-minute minimum windows remain. The regular 101-history profile is unchanged. Source `2503b03` passed completed regular and dedicated extended CI; earlier 201-history results retain their recorded source revisions. [Procedure, evidence and limits](STATUS.md#extended-outage-with-401-historical-payments).

A controlled actual-CLI test now kills a test-instrumented writer immediately before SQLite finalization COMMIT, verifies its uncommitted journal/status/audit writes are invisible to a fresh reader, and requires exact rollback before autonomous normal restart. Local and reference Linux regular CI passed; Besu compatibility passed separately. [Evidence and limits](STATUS.md#actual-cli-finalization-commit-crash).

The explicit dashboard Reconcile response has a 60-second client deadline; timeout guidance explains that the server may still finish and no automatic resubmission occurs. The native HTTP control retains shutdown draining and proves a late review/audit commit survives reopen after disconnection. Reviewed source `afb8f74a5be7e36c24feccc57bdec718fbff2f1c` passed all 1,598 regular CI tests, typecheck, build, source count and the aggregate gate. Browser/mounted App interaction remains unverified. [Evidence and limits](STATUS.md#dashboard-reconciliation-response-deadline).

A bounded settlement-event observer now has its own durable database, atomic block checkpoints, canonical revalidation and exact no-write Store replay. Its actual CLI control indexes two outside-API settlements sharing one transaction, resumes after reopen and retains evidence when the canonical checkpoint changes. Observation controls and the full 1,683-test regular CI suite passed; the live Besu scenario has 16 checks, including three normal observer processes. It does not repair journals or prove RPC completeness. [Procedure](docs/INDEXER.md) · [Evidence and limits](STATUS.md#durable-settlement-event-observer).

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

## Next increments

1. Extend the verified 401-payment history and two-window receipt-outage case toward larger datasets, longer outages, sustained load and soak validation with explicit observation boundaries.
2. Extend the bounded EOA and contract-wallet quorum scenarios to other failure timings, malicious peers, arbitrary partitions and independent-host failures.
3. Consider reviewed token-metadata governance beyond the configured display registry. Unconfigured assets retain exact base units.
4. Extend the bounded event observer toward longer histories, sustained operation and reviewed comparisons with API-submitted records.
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
