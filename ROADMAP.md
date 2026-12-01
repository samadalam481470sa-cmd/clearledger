# ClearLedger roadmap

Prioritize verified payment correctness and demonstrable engineering over source size.

## Verified baseline

Source `4cb06b68e11d8632c2f0bc3aeebca18c5c4ab8c2` passed all 1,592 regular Linux tests across two native Node shards (479 + 1,113), with zero failures or skips. Both shard jobs passed all 13 steps, including vendored Besu verification, fresh install, pinned toolchain, strict typecheck, build and source count; the existing `verify` gate passed all three steps. The successful case-title multiset exactly matched the preceding source. Its unchanged default recovery profile retained 101 historical settlements and healed to 103 journals/reconciliation 103/0. [Regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46679495288) · [Profile verification](STATUS.md#extended-outage-with-201-historical-payments).

Besu source `71a6d22ed3975a349ace4096446b456fa726ae7d` passed all 14 Besu checks in 445,813 ms, retaining the existing single-host settlement, one-/two-validator failure, three CLI fault kills across four lifetimes, canonical inclusion-before-journal recovery, wallet recovery/revocation and final reconciliation 3/0. The upload connection policy is exercised by native HTTP tests; this Besu run is compatibility verification of the unchanged network scenario. Parent providers remain alive, wallet phases are manually driven and validators share one host. Besu fault injection inside SQLite finalization and arbitrary failure timing remain open. [Besu CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46635724490) · [Earlier detailed inclusion-crash evidence](STATUS.md#besu-crash-after-inclusion-before-journaling).

The CLI rollback case is included in the regular suite. On source `4cb06b6`, extended receipt-outage CI retained 201 historical settlements and eight frozen journal continuations across abrupt actual-CLI restart. Windows of 318,320/318,665 ms measured 636,985 ms active, with 30 bursts/960 authenticated HTTP 200 responses each. All three capped 100-row overview/oldest-lookup controls passed. Healing produced 203 journals, fresh pages of eight full 25-entry pages plus three entries, 609 audit events and reconciliation 203/0 in 5,582 ms. Setup of 326,460 ms and cooldown of 60,178 ms were excluded from active observation. [Extended CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46679495364) · [Evidence and limits](STATUS.md#extended-outage-with-201-historical-payments). Earlier 101- and 26-record measurements remain tied to their original sources in STATUS.

Reconciliation reports distinguish new flags from all outstanding reviews. Known local journal contradictions are reviewed before RPC, with the original evidence retained. Totals validate posting relationships, retained transfer fields, inclusion metadata and transaction hash uniqueness across posted journals. The dashboard supports cursor pages with bounded client waits, exact payment lookup and separate journaled settled/review volume. Independent overview and totals refreshes now have client deadlines and retain last-good data through stalled responses. Browser layout, mounted interaction and accessibility remain unverified under the existing origin denial.

A conservative cumulative-gas check now retains unresolved reservations or flags journaled settlements when reported receipt gas contradicts the snapshot’s one- and two-dimension accounting bound. It preserves original evidence and does not infer the active fork or independently authenticate the chain. [Verification and limits](STATUS.md#conservative-cumulative-gas-ceiling).

Fresh payment and journal cursors reject unsupported insertion maxima with fixed HTTP 400 errors while previously issued cursors retain their captured range. This preserves the ledger and does not add arbitrary 64-bit or mixed-nonpositive insertion support. [Boundary verification](STATUS.md#exact-pagination-range-boundaries).

The count is 648,440 nonblank source lines, comprising 25,528 application-area lines and 622,912 attributed Besu lines, including comments and tests. The application area includes the attributed signature-check adaptation. Historical measurements and earlier failures remain tied to their recorded revisions in [STATUS.md](STATUS.md) and [VALIDATION.md](docs/VALIDATION.md).

Dashboard static serving now completes directory requests with fixed 404 responses and reads regular files before sending success headers. Native HTTP controls preserve asset bytes/security headers and verify zero payment/RPC calls; generic filesystem failures use a fixed 500 diagnostic. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#dashboard-static-file-responses).

Oversized unfinished uploads now explicitly close after their fixed 422 response, permitting graceful listener close without client EOF. Native controls verify framing, byte boundaries, guards and socket closure before client cleanup; the existing reader and configured deadlines remain. Completed regular and Besu CI remain recorded at their respective source revisions. [Verification and limits](STATUS.md#oversized-upload-connection-closure).

The extended recovery test now requires 201 historical settlements and eight frozen journal continuations, with 32-request bursts about every ten seconds and healing to 203 journals/reconciliation 203/0. The regular profile retains 101 historical settlements and its existing observation settings. Both profiles passed completed source-bound regular and extended CI. [Procedure, evidence and limits](STATUS.md#extended-outage-with-201-historical-payments).

A controlled actual-CLI test now kills a test-instrumented writer immediately before SQLite finalization COMMIT, verifies its uncommitted journal/status/audit writes are invisible to a fresh reader, and requires exact rollback before autonomous normal restart. Local runtime verification passed; source-bound regular/Besu CI is pending. [Evidence and limits](STATUS.md#actual-cli-finalization-commit-crash).

## Next increments

1. Extend the verified 201-payment history and two-window receipt-outage case toward larger datasets, longer outages, sustained load and soak validation with explicit observation boundaries.
2. Extend the bounded EOA and contract-wallet quorum scenarios to other failure timings, malicious peers, arbitrary partitions and independent-host failures.
3. Consider reviewed token-metadata governance beyond the configured display registry. Unconfigured assets retain exact base units.
4. Add a durable event indexer with checkpoints, canonical-block validation and controlled replay.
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
