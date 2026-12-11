# Besu development network

The supplied configuration has four Besu 26.10.1 QBFT validators plus a separate RPC gateway. It passed real Docker acceptance on a single GitHub Actions Ubuntu host: agreement, signed settlement, progress with one stopped validator, a healthy-RPC no-finalization window with two stopped, and same-transaction settlement after quorum restoration. Docker remains unavailable on the initial Windows host, where this scenario has not been run.

1. Install Node.js 24+, npm, Docker, and Compose.
2. Run `npm ci`, then `npm run network:generate`.
3. Run `docker compose -f network/compose.yaml up -d`.
4. Run `npm run network:verify` to execute the bounded acceptance checks described below.
5. Optionally run `npm run network:deploy` to save separate test-account deployment details.
6. Configure RPC service variables from that generated deployment and run `npm start`.

Before generation and Docker startup on Linux, match the non-root container identity to the user creating the private keys:

```sh
export BESU_CONTAINER_UID=$(id -u)
export BESU_CONTAINER_GID=$(id -g)
```

Compose defaults to UID/GID 1000:1000 when these are unset. On Windows Docker Desktop, keep that default unless your installation requires another identity; Windows directory ACLs govern host access. Do not make validator keys world-readable to work around a mismatch.

The generator creates random validator identities, genesis RLP data, static peers, valid newline-terminated TOML node-permission lists, and a funded development deployment account. Each node receives an identical genesis copy inside its own read-only configuration mount, plus a separately mounted host-owned writable `generated/validatorN/data/` directory. It refuses to replace an existing `network/generated/` directory. Generated account credentials and validator keys are ignored by Git.

Chain ID is 20261024, with a two-second block period, four-second request timeout, and zero gas price. The contracts target Paris-compatible bytecode. File mode 0600 is requested for keys where supported; Windows directory ACLs remain the operating-system boundary.

Validators have no published host ports and remain exclusively on the internal `settlement` network. A separate `rpc` gateway joins `settlement` and the ordinary `rpc-access` bridge and publishes only host-loopback ports: validator 1 through 8545, validator 2 through 8546, validator 3 through 8547, and validator 4 through 8548. The acceptance script reaches all four through this gateway. This avoids relying on host-port forwarding directly from an internal-only validator network.

Nodes use fixed addresses in the isolated `172.28.77.0/24` bridge, advertise those addresses with `BESU_P2P_HOST`, and disable NAT discovery with `--nat-method=NONE`. If that subnet conflicts locally, update addresses, advertisements, and peers consistently.

Validator containers run as the configured non-root UID/GID. Keys retain mode 0600 and config mounts remain read-only, while only each node's data bind directory is writable. CI exports the runner's UID/GID before generating files, matching ownership without broadening key permissions. These development choices still need a reviewed production deployment design.

The verified Docker Hub release image is pinned as `hyperledger/besu:26.10.1@sha256:47aa21463213abcddc5972bc79443e6806c1c7c68e8f36ed33222882fbad8752`. JVM options `-Xms128m -Xmx512m` bound each development container's heap for CI; they are not a production capacity recommendation.

The RPC gateway uses official `nginx:stable-alpine@sha256:47928bf67eb62a1863cb08d9ecb52d3e704304ba614eaee17884204677702951`, runs as UID/GID 101, and puts PID/temporary files under `/tmp`. It mounts only `network/rpc.conf` read-only, has no validator keys, and fixes the upstream Host header to `127.0.0.1` for Besu's configured host allowlist. RPC is not authenticated and must stay loopback-only.

Node permissioning does not make transactions private. Token account eligibility is a separate application policy. All five containers share one host; the four validators are not independent failure domains.

## Executable acceptance checks

`npm run network:verify` connects to all four loopback RPC endpoints and checks:

- All four report chain ID 20261024, the generated QBFT validator membership, and a common canonical block hash with close head heights.
- Fresh test contracts execute a signed 125 dUSD payment, yield one transfer journal, and reconcile without exceptions.
- Stopping only `validator4` in the exact `clearledger-dev` Compose project leaves the other three progressing by at least two blocks and agreeing on the chain.
- The extension then stops validator 3, uses an actual RPC CLI for a queued payment, kills/restarts that CLI against the same bound ledger, observes healthy two-node no-finalization and restores quorum for autonomous recovery. It then restarts validator 4 for all-four catch-up. Its measured bounds and results are recorded separately below.
- A later contract-wallet payment undergoes a second two-validator stop, pending-transaction observation and recovery of the same signed reservation. All four validators catch up before wallet authorization revocation and financial state agreement.
- Three actual event-observer CLI passes use a separate file: two EOA events, one additional wallet event after resume, then zero new events. The repeat may retain newer empty blocks. Financial snapshots and the relayer mined nonce must remain unchanged around each pass. See the observer procedure below.

The script has a ten-minute budget, bounded RPC/Compose operations, tracks both test-stopped validators 3 and 4 for best-effort restart on failure after all registered CLI processes have confirmed closure, and avoids logging generated keys. It does not stop other Docker projects or services. Its SQLite journal is file-backed in a new ignored `network/generated/acceptance-ledger-...` directory and left by the script for inspection. CI does not upload this database, and the runner is ephemeral. The acceptance driver never overwrites generated keys or previous ledgers; `network:deploy` separately writes ignored reusable development-account credentials.

`.github/workflows/network.yml` runs this acceptance path on relevant pushes or manual dispatch, with a 15-minute job budget. Its cleanup removes only the workflow's ephemeral Compose network/volumes. Initial runs exposed key ownership and internal-network host-access issues; the non-root identity/data-bind configuration and separate gateway resolved those boundaries, with all gateway temporary/cache paths under `/tmp`.

The successful [network run 40189385292](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40189385292), job `121156932986`, verified source head `0091aa306111e67855ccda6d08435e15aaae6e5a`:

- Four validators agreed at block 1 with heads `[1,1,1,1]`.
- A signed 125 dUSD transfer (`125000000` base units) settled at block 23, produced one journal row, and reconciled without exceptions.
- Validator 4 stopped at height 24; the remaining three advanced to 26 and agreed on the canonical block.
- After restart, all four caught up to height 28 and agreed again.

The complete acceptance scenario took 77,920 ms. This is scenario duration, not a throughput or settlement-latency benchmark. The regular [56-test/build workflow](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40189385293) passed for the same source head.

Two generator/configuration tests pass for cryptographic identity/membership consistency, enodes, copied genesis, minimal round-zero RLP, permission TOML, and refusal to replace existing keys. They do not execute consensus.

## Verified bounded quorum-loss and recovery

With four configured validators, the pinned Besu implementation calculates a required quorum of three (`ceil(2N/3)`); see [BftHelpers.java](../upstream/besu-26.10.1/consensus/common/src/main/java/org/hyperledger/besu/consensus/common/bft/BftHelpers.java). The current procedure, including the observer extension below, passed on source `0d7a218` as recorded in [the current evidence](../STATUS.md#besu-settlement-event-observer-acceptance); earlier measurements remain tied to their revisions.

1. After the existing one-validator progress check, stop validator 3 as well, leaving validators 1 and 2 active.
2. Allow already-in-flight blocks to drain until successful RPC probes show the two healthy latest heads equal, agreeing, and stable for at least eight seconds.
3. Accept a second valid signed authorization for 37.5 dUSD with payer nonce 1, close the parent Store and let the first actual RPC CLI dispatch it autonomously. Observe its committed reservation, schema, context and complete logical ledger through a native read-only connection. Require the original transaction pending on both live nodes before SIGKILL and confirmed closure. Start CLI2 against the same bound file and ownership sidecar and require the exact original checkpoint. After a full 20-second no-quorum window, force CLI2 to exit by SIGKILL, confirm closure and lease release, then start a distinct CLI3 and repeat a fresh full 20-second window. Every sample requires the same height/hash, null receipts, the original transaction pending on both nodes, recipient balance still 125 dUSD, payer nonce still 1, unchanged canonical relayer nonce, one journal and identical original raw/hash. Parent Store writes and manual worker ticks remain stopped. RPC failures fail observation rather than counting as a halted chain.
4. Arm the persistent successful-receipt gate, restore validator 3 and allow up to 300 seconds for three-node recovery within the shared script deadline. Direct peers must prove the same canonical receipt at block N and common head at least N+1, recipient balance 162.5 dUSD, payer nonce 2 and one additional canonical native nonce. With every successful matching receipt withheld, CLI3 must retain its exact broadcast checkpoint and ownership, a live held exchange and zero delivery before SIGKILL fault three. Confirm close and lease release, then start instrumented CLI4 while the gate remains held. Observe its bound listener, ownership and exact checkpoint before releasing receipts. Require the open pre-COMMIT writer witness of two journals/six audits against an independent committed reader's one/five. Force SIGKILL fault four, confirm close/lease release and independently reopen to prove exact rollback before starting normal CLI5. Require original raw/hash recovery, two journals/six audits/sequence six and authenticated reconciliation 2/0. Confirm CLI5's cleanup stop and lease release before reopening the parent Store; cleanup is separate from four faults.
5. Restart validator 4 and require all-four catch-up/agreement. Cleanup restores test-stopped validators on failure after all registered CLI processes close. If termination remains unconfirmed, it retains the ledger, skips restoration and fails; the workflow still removes its ephemeral network.

Thirteen deterministic observation-helper tests passed in 278.4717 ms; the combined helper/configuration checks passed all 15 tests in 725.2262 ms. The full local suite passed 109/109, and [regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40215923258) passed the same 109 tests, typecheck, build, and count. The observation helper uses a monotonic clock; deterministic tests alone do not verify consensus.

The first [extended real run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40215923176) held matching two-node height/hash at 26 for 20,093.496795 ms across 20 healthy observations, with the second payment unjournaled and balance/nonce unchanged. It then failed to restore progress within its original 120-second bound after restarting validator 3.

The successful retry raised only that recovery polling bound to 300 seconds, retaining the strict no-quorum, same-hash/raw-byte, journal, balance, and nonce assertions. The bound follows observed exponential round backoff and rotating proposer timing while a restarted node starts at round zero; it is a diagnostic allowance, not a recovery SLO or guarantee. No experimental consensus flags or coordinated restart were added. The global script budget remains ten minutes inside a 15-minute workflow job.

Source [`d2dd93c794645ca621516d597f60d2f59a60fc09`](https://github.com/samadalam481470sa-cmd/clearledger/commit/d2dd93c794645ca621516d597f60d2f59a60fc09) passed [network run `40216704663`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40216704663), job `121239290629`:

- All four initially agreed at block 1; 125 dUSD settled at block 23 with one journal.
- Stopping validator 4 allowed progress 24→26. Stopping validator 3 then left two healthy heads at 26, unchanged for 20,105.430764 ms across 20 successful samples, with the 37.5 dUSD transaction still unjournaled and balance/nonce unchanged.
- Restoring validator 3 produced three agreeing heads at 28. The same pending transaction settled at block 27, yielding two journals, payer nonce 2, recipient balance 162.5 dUSD, and zero reconciliation exceptions.
- Restoring validator 4 produced four agreeing heads at 30.

The full scenario took 237,137 ms. This is total acceptance-scenario duration, not throughput or settlement latency. The same source passed [regular CI `40216704639`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/40216704639) with 109 tests, typecheck, build, and source count. Run conclusions, all job steps, and logs were verified.

A bounded 20-second window on one host does not test malicious validators, arbitrary partitions, independent-host failures, prolonged outages, or production safety/liveness.

## Autonomous RPC CLI restart during quorum loss

Before accepting any payment, the driver binds its new empty ledger to the chain ID, genesis hash, router and relayer. For the second EOA payment it closes the parent Store and starts the actual RPC entry point with chain 20261024 and two confirmations. The CLI performs normal startup checks, acquires database ownership, binds its loopback listener and dispatches autonomously. A read-only SQLite connection observes its committed reservation and retained history; the driver waits for that original transaction to be pending on both live nodes before killing the first CLI and confirming closure.

CLI2 preserves the complete broadcast checkpoint through a full 20-second no-quorum observation before the second SIGKILL fault. CLI3 repeats that independent window. After quorum restoration, a dedicated proxy holds every successful receipt for the original hash while direct peers establish canonical inclusion at depth two; the local row remains broadcast with one prior journal and five audit events. CLI3 is killed before local receipt delivery. Confirmed close, ownership release and exact checkpoint retention precede the fourth startup.

CLI4 imports the test-only SQLite finalization gate. The parent observes its validated bound loopback URL and live ownership without an HTTP health/configuration probe: such a probe can batch with the held receipt. Only after rechecking the exact committed checkpoint does the parent release receipts. Inside the real finalization transaction, a sanitized marker must identify an open transaction, the original canonical payment/journal, two total journals and six audits with one target settlement event. A fresh read-only connection must still see the original one-journal/five-audit checkpoint and sequence five. SIGKILL, confirmed close, released ownership and another independent read-only reopen must prove exact rollback before normal CLI5 starts without the preload. It autonomously commits the original raw/hash once with two journals, six contiguous audit sequences, one target settled audit and authenticated reconciliation 2/0. The 37.5 dUSD payment consumes one total additional native nonce across these lifetimes; this does not measure redundant RPC send attempts.

All five children register before readiness and must close before the parent Store reopens for the wallet phase. CLI5's final stop is cleanup, separate from the four fault kills. Proxy shutdown disables delivery before releasing waits. The summary has 16 checks within unchanged 600-second script/15-minute job bounds. Matching receipt exchanges preserve original HTTP status/body bytes; co-batched items share the delay. The parked writer cannot serve HTTP. Parent providers remain alive and all validators share one host. This is a controlled process crash before native COMMIT, not physical WAL flush, power loss, arbitrary timing or chain-reorganization evidence. [Finalization-boundary evidence](../STATUS.md#besu-finalization-commit-crash).

On reviewed source `afd521ca61e14ac901de7fc810d2a60a45c6d59f` (tree `4101afb6e3848067959db84df3ec47fbe244f96c`), [Besu run `46745562341`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46745562341), job `142994192057`, passed all 15 job steps; its 15-check acceptance scenario took 395,186 ms. Five distinct CLI lifetimes exercised four SIGKILL faults; CLI4 reported an open pre-COMMIT transaction with two journals/six audits while an independent reader retained one/five. Exact rollback before CLI5 and normal recovery of the original transaction produced two journals/six audits and reconciliation 2/0, with native nonce 1 to 2. CLI5's final kill was cleanup. Four validators caught up at 31; later wallet recovery/revocation finished at all-four height 47 with three journals and reconciliation 3/0. Same-source [regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46745562380) passed all 1,593 tests, typecheck, build, count and the aggregate gate. [Full source-bound evidence and limits](../STATUS.md#besu-finalization-commit-crash).

On source `b1a95fb25916be670de8a82c33e5dca3c08545a7` (tree `2417f60757aee715be3ea7ba1af411f190b07360`), all 14 acceptance checks passed in 446,344 ms, and all 15 network job steps succeeded. Actual CLI PIDs 5311/5331/5510/7798 exercised three SIGKILL fault boundaries. CLI2/CLI3 retained the original height/hash 26 through independent 20,061.351578/20,059.012117 ms no-quorum windows, each with 20 observations. Before the third fault, two direct peers agreed on canonical receipt block 27 and common head 28; payee/payer/native state had advanced, while the local row remained broadcast with one prior journal and no target settled audit. The gate had one matched/live held HTTP exchange, zero delivered exchanges and unreleased state. Confirmed close retained that exact checkpoint. CLI4 recovered the same original raw/hash once, with total native nonce 1 to 2, two journals, one added settled audit and authenticated reconciliation 2/0; its final kill was cleanup. All four caught up at height 30. Wallet recovery/revocation then finished at four-node height 46 with three journals and reconciliation 3/0. This verifies a crash after inclusion while local receipt delivery is blocked; it does not inject a kill inside SQLite finalization. Scenario runtime is not throughput or settlement latency. [Completed network run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46579741957), job `142411005003` · [Same-source regular CI: 1,565 passing tests](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46579741821), job `142411004481` · [Full evidence and limits](../STATUS.md#besu-crash-after-inclusion-before-journaling).

On reviewed source `08e36039aafbbafdb530c4fe436327bd2ca36b0a`, the repeated-crash scenario passed all 13 Besu checks in 394,337 ms. Actual CLI PIDs 5358/5378/5556 exercised two unresolved SIGKILL faults; the original ledger survived both handoffs with exact checkpoint/context/ownership evidence. The two restarted lifetimes held height/hash 27 through separate 20,060.098809 and 20,056.913341 ms windows, each with 20 observations, before validator restoration. CLI3 recovered the original 37.5 dUSD transaction at block 28 with native nonce 1 to 2, two journals and authenticated reconciliation 2/0. Its final SIGKILL was cleanup. The same run completed wallet quorum recovery, revocation and final three-journal reconciliation 3/0 at height 48. [Completed network run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/45723706364) · [Full source-bound evidence and limits](../STATUS.md#repeated-cli-crashes-during-besu-quorum-loss).

The earlier source-bound runs above observed committed state before SIGKILL and did not interrupt SQLite finalization. The current driver adds the instrumented pre-COMMIT boundary described above. Parent/provider survival, single-host operation, power loss and arbitrary timing remain verification limits. Later wallet phases use the parent PaymentService.

## Settlement event observer acceptance

The current driver adds a sixteenth acceptance check using the actual signer-free one-shot observer CLI. After EOA recovery and all-four catch-up, its first pass indexes from genesis into a separate observation file and requires exactly the 125 and 37.5 dUSD events. After wallet settlement, revocation and financial reconciliation, a fresh process resumes at the saved next height and adds exactly the 12.5 dUSD wallet event. A third process resumes again and adds zero events, retaining all three prior records. New empty QBFT blocks can advance this final checkpoint.

Every invocation uses two confirmations and at most 64 blocks, validates its report, exits naturally with code zero and reopens its durable Store. Global counts, prior blocks/events, exact accepted payment and journal fields, canonical receipt identity, transaction/log positions and ABI bytes are checked. Around each invocation, the financial schema/rows/audit/context/sequence snapshot, parent financial connection total_changes and mined relayer nonce must be unchanged. Financial DB_PATH deliberately points at the real ledger while INDEXER_DB_PATH selects a different file. Children inherit whitelisted runtime/configuration variables and fixed invalid signer/API sentinels, never the real signer or API token.

The three observer lifetimes are separate from the five financial CLI lifetimes/four fault kills. Cleanup registers all observer processes before awaiting, attempts bounded closure before parent provider disposal, requires confirmed closure before restoring validators and fails while retaining databases if closure is unconfirmed. No new settlement transaction or key is created for indexing. The original 600-second script and 15-minute job budgets remain. The workflow watches both the standalone entry point and shared test launcher.

Local strict typecheck, the extracted actual-CLI native case and all 18 network configuration/quorum controls passed; this Windows host has no Docker runtime. Reviewed source `0d7a21896e8cf946e3626d444ac2590edb45a203` passed [Besu CI `47027828175`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47027828175), job `143985043058`, all 15 steps and all 16 checks in a 324,521 ms scenario. Three observer PIDs exited naturally: ranges [0,30), [30,47), [47,48) added 2/1/0 events, retained 2/3/3 events and persisted checkpoints 29/46/47. The last pass wrote one empty block. Receipts matched 125/37.5/12.5 dUSD settlements at blocks 22/26/43, all transaction index 0/log index 1. Financial state and parent write counts stayed unchanged; mined relayer nonce stayed 2→2, then 3→3 twice. Existing financial faults, wallet recovery/revocation and three-journal reconciliation 3/0 passed. Same-source [regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47027828120) passed all 1,644 tests, both 13-step shard jobs and the three-step aggregate gate. Historical 15-check measurements above retain their original sources. The financial all-four agreement precedes the last two observer passes; later confirmed horizons/checkpoints are reported separately. [Current evidence and limits](../STATUS.md#besu-settlement-event-observer-acceptance).

This checks three known API settlements against trusted RPC observations. It does not prove independent chain completeness, batching/reorganization behavior on Besu, prolonged operation or independent-host reliability. Native batching and checkpoint-replacement controls remain documented in the [observer guide](INDEXER.md).

## Stored-journal comparison acceptance

After the final observer pass, a seventeenth check runs `scripts/compare-observation.ts` three times against the real acceptance ledger and retained observation file: once for each of the two EOA settlements and once for the settled wallet payment. The failed revoked payment is excluded because it has no journal. Each subprocess uses the shared native-test launcher with bounded capture/exit and a restricted environment containing no actual RPC URL, signer key or API token. The existing 600-second script and 15-minute job limits remain.

Every process must finish naturally with exit zero and emit exactly one complete public report. The expected report is built from the accepted public payment, journal inclusion and previously receipt-validated observer snapshot, rather than the comparator implementation. The driver checks version/scope, record ID/status, context, captured boundary/checkpoint, recorded block, all public transfer/inclusion fields, transaction/log positions and an empty difference list. Assertions use fixed diagnostics, and raw child stderr is never copied to network logs.

Fresh read-only transactions capture full logical projections of both databases around each command. Separate persistent read-only watchers detect changed database write versions, while the financial parent's write count and mined relayer nonce must remain unchanged. These witnesses do not open a writable Store or claim a joint atomic snapshot across independent writers. All comparison children and read-only connections have owned cleanup; unconfirmed closure retains files and prevents validator restoration. The workflow also watches the new shared launcher.

The three comparisons occur after wallet revocation. A stored match therefore demonstrates public saved-evidence agreement and does not establish current wallet authorization, current canonical chain truth, independent completeness or financial repair. The parent driver performs separate chain checks; the offline command receives no real RPC/signer configuration. [Source-bound verification and measured limits](../STATUS.md#live-besu-journal-observation-comparison).

## Earlier manual fixture-worker evidence

Source `e4941074faf23d20bdc86f5d7972f66310e89296` passed all 12 acceptance checks in 366,063 ms, including this SIGKILL/reopen sequence and the later contract-wallet scenario. All 15 job steps passed; final reconciliation was 3/0 with all four heads at height 45. [Verified run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/44678809244) · [Detailed evidence](../STATUS.md#file-backed-besu-fixture-worker-crash-recovery).

That earlier source used a manually ticked PaymentService fixture child and did not exercise full RPC CLI startup or ownership. The current driver replaces that phase with the autonomous CLI flow above; the earlier measurement remains tied to its original source. Parent/provider survival and single-host limitations still apply.

## Contract-wallet quorum recovery

After the EOA recovery sequence, the script configures a caller-bound test wallet with 100 dUSD and router approval. It then stops validators 4 and 3, waits for eight seconds of stable agreement between the two reachable nodes, and reserves a 12.5 dUSD wallet payment.

The strict 20-second observation requires both nodes to retain the pending transaction and return null receipts. Every sample also checks the exact saved payment, journal, audit and SQLite write-count projection, a wallet balance of 100 dUSD, recipient balance of 162.5 dUSD, wallet nonce 0 and EOA payer nonce 2. The mined native relayer nonce must stay at its pre-wallet value.

Restoring validator 3 must produce progress and settle the original wallet hash and signed bytes. The script checks one native nonce consumed, three total journals, a wallet balance of 87.5 dUSD and recipient balance of 175 dUSD. Validator 4 then catches up through the settlement before the existing queued wallet-revocation check and final four-node state comparison.

Both recovery polls share the script’s 600-second global deadline. The 300-second poll limits are clipped by the remaining budget. The scenario uses one Docker host and a test wallet. [Measured verification](../STATUS.md#contract-wallet-recovery-after-quorum-loss).

The live run held the wallet phase at height 38 for 20,100.766263 ms across 20 healthy samples. The same transaction settled at block 39, all four validators caught up at height 42, and final revocation/state checks agreed at height 44 with three journals and reconciliation 3/0. All 11 acceptance checks passed in 364,542 ms. [Besu acceptance](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/42355593856).

Still beyond verified acceptance: other failure timings, malicious/unapproved peers, arbitrary partitions, independent-host failures, prolonged soak/load behavior, external port probing, and production fault tolerance. The bounded two-stop case establishes none of those broader guarantees.

References: [Besu QBFT tutorial](https://docs.besu-eth.org/private-networks/tutorials/qbft), [permissioning](https://docs.besu-eth.org/private-networks/concepts/permissioning).
