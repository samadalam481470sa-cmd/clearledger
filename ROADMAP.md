# ClearLedger roadmap

Prioritize verified payment correctness and demonstrable engineering over source size.

## Verified baseline

Source `7955e1c37c0c77b0db1a516c6720558bcd513f75` passed all 1,565 regular Linux tests across two native Node file shards (494 + 1,071), with zero failures or skips. Both shard jobs passed all 13 steps, including vendored Besu verification, fresh install, pinned toolchain checks, strict typecheck, build and source-report verification. The existing `verify` status passed its three-step aggregate gate. The combined successful case-title multiset, retaining duplicate counts, exactly matched the preceding serial run. Local partition/failure controls and actual reference-toolchain CI verify this scheduling change; it adds no payment/fault scenarios. [Regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46625319133) · [Partition evidence and limits](STATUS.md#native-test-shards-in-regular-ci).

Besu source `b1a95fb25916be670de8a82c33e5dca3c08545a7` passed all 14 Besu checks in 446,344 ms. Four distinct CLI lifetimes retained the original reservation across two unresolved SIGKILL faults and separate 20,061.351578/20,059.012117 ms no-quorum windows. After quorum restoration, two direct peers proved canonical receipt block 27 with common head 28 while a test proxy withheld the receipt and the exact local checkpoint remained broadcast with one prior journal and no target settled audit. CLI3 was then killed; CLI4 recovered the same original raw/hash once with native nonce 1 to 2, two journals and authenticated reconciliation 2/0. Its final stop was cleanup, separate from the three fault kills. Wallet recovery/revocation and final reconciliation 3/0 passed. This covers a crash after inclusion with receipt delivery blocked; kills inside SQLite finalization and arbitrary failure timing remain open. Parent providers stay alive, wallet phases are manually driven and validators share one host. [Besu CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46579741957).

The CLI rollback case is included in the regular suite. On source `14e5a43caac52ce8548bbaf5e2cb2f7ceb6088ac`, extended receipt-outage CI retained 101 historical settlements and four frozen journal continuation pages across abrupt CLI restart. Two five-minute windows measured 644,596 ms active and 1,920 authenticated HTTP 200 responses in bursts of 16. All three capped overview/oldest-lookup controls passed. Healing produced 103 journals, fresh pages 25/25/25/25/3 and reconciliation 103/0. Setup and rate-bucket cooldown are excluded from active observations. [Extended outage CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/45411379967) · [Evidence and limits](STATUS.md#multi-page-journal-history-during-receipt-outage). Earlier 26-record measurements remain tied to their original source in STATUS.

Reconciliation reports distinguish new flags from all outstanding reviews. Known local journal contradictions are reviewed before RPC, with the original evidence retained. Totals validate posting relationships, retained transfer fields, inclusion metadata and transaction hash uniqueness across posted journals. The dashboard supports cursor pages with bounded client waits, exact payment lookup and separate journaled settled/review volume. Independent overview and totals refreshes now have client deadlines and retain last-good data through stalled responses. Browser layout, mounted interaction and accessibility remain unverified under the existing origin denial.

A conservative cumulative-gas check now retains unresolved reservations or flags journaled settlements when reported receipt gas contradicts the snapshot’s one- and two-dimension accounting bound. It preserves original evidence and does not infer the active fork or independently authenticate the chain. [Verification and limits](STATUS.md#conservative-cumulative-gas-ceiling).

Fresh payment and journal cursors reject unsupported insertion maxima with fixed HTTP 400 errors while previously issued cursors retain their captured range. This preserves the ledger and does not add arbitrary 64-bit or mixed-nonpositive insertion support. [Boundary verification](STATUS.md#exact-pagination-range-boundaries).

The count is 647,774 nonblank source lines, comprising 24,862 application-area lines and 622,912 attributed Besu lines, including comments and tests. The application area includes the attributed signature-check adaptation. Historical measurements and earlier failures remain tied to their recorded revisions in [STATUS.md](STATUS.md) and [VALIDATION.md](docs/VALIDATION.md).

Dashboard static serving now completes directory requests with fixed 404 responses and reads regular files before sending success headers. Native HTTP controls preserve asset bytes/security headers and verify zero payment/RPC calls; generic filesystem failures use a fixed 500 diagnostic. Source-bound regular/Besu CI is pending. [Verification and limits](STATUS.md#dashboard-static-file-responses).

## Next increments

1. Extend the verified 101-payment history and two-window receipt-outage case toward larger datasets, longer outages, sustained load and soak validation with explicit observation boundaries.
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
