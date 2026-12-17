# Settlement event observations

`npm run index:events` reads confirmed `PaymentSettled` events from a configured router into a separate SQLite observation database. Each invocation performs one bounded pass and exits. It can observe router calls made outside ClearLedger's API, including several settlements emitted by one authorized batching transaction.

The observer does not sign, broadcast, accept payments, create transfer journals, change payment statuses or call financial reconciliation. Its event count describes received observations, not balances, reserves or independently proven chain completeness. [Verification and limits](../STATUS.md#durable-settlement-event-observer).

## Run one pass

Use a running development RPC and the address of its deployed SettlementRouter. From the repository directory in PowerShell:

```powershell
$env:RPC_URL = 'http://127.0.0.1:8545'
$env:CHAIN_ID = '20261024'
$env:ROUTER_ADDRESS = '<deployed SettlementRouter address>'
$env:INDEXER_DB_PATH = 'data/settlement-observations.sqlite'
$env:INDEX_FROM_BLOCK = '0'
npm run index:events
```

No relayer private key or API token is needed. `INDEXER_DB_PATH` is required and never falls back to the financial `DB_PATH`. The CLI resolves it against the current directory and creates its parent directory after RPC identity/code checks. Keep this database separate from the payment ledger; generated databases belong under ignored runtime paths and must not be committed.

| Setting | Meaning |
| --- | --- |
| `RPC_URL` | Required HTTP(S) RPC endpoint; never persisted in the observation context or printed on failure |
| `CHAIN_ID` | Required positive JavaScript-safe chain ID, matched to the provider |
| `ROUTER_ADDRESS` | Required nonzero router address; CLI requires currently nonempty code |
| `INDEXER_DB_PATH` | Required durable SQLite path, independent of `DB_PATH`; CLI refuses `:memory:` |
| `INDEX_FROM_BLOCK` | Required first included height, from 0 through 9,007,199,254,740,990; earlier history is excluded |
| `INDEX_CONFIRMATIONS` | Required depth for new observations: default 2, supported 1..1024 |
| `INDEX_MAX_BLOCKS` | Maximum blocks committed this pass: default 32, supported 1..64 |
| `RPC_TIMEOUT_MS` | Existing per-exchange RPC timeout: default 5,000 ms, supported 1..60,000 |

These budgets limit blocks and individual HTTP exchanges, not total wall-clock duration or RPC response size. Each block may contain at most 10,000 matching events. The CLI is a one-shot tool, with no background scheduler, HTTP endpoint or dashboard integration.

Successful stdout contains one JSON report. `fromBlock` is the next height at entry, `nextBlock` is the next height after this pass, and `indexedBlocks`/`indexedEvents` count only this invocation's new observations. `checkpoint` identifies the last committed block, or is null before the first commit. `confirmedHead` is the fixed initial head minus confirmation depth plus one, or null when that is negative. Rerun the command to continue; a caught-up run adds no blocks or events.

## Durable boundary

`observation_context` binds version, chain ID, genesis hash, normalized router, first height and confirmation policy. Changing a bound value refuses the existing database. Initialization accepts only an empty, unmarked user schema or this observer's recognized schema; financial/unknown schemas and empty databases carrying a nonzero `application_id` or `user_version` are refused before DDL or persistent journal-mode changes.

The separate `observed_blocks`, `observed_events` and `observation_checkpoint` tables retain block headers, decoded public fields and original topics/data bytes in normalized hexadecimal form. Empty blocks are recorded too. Observation identity includes block/log position; transaction hash alone is not unique because one outer transaction can emit multiple settlements. Repeated payer/payment IDs are refused.

Each append uses one synchronous `BEGIN IMMEDIATE` transaction for the block, all its events and the checkpoint. A saved expected checkpoint is compared inside that transaction, so stale concurrent work cannot append against a different tip. Blocks must be contiguous and link to the previous hash. WAL and `synchronous=FULL` apply to the recognized observation database. The Store API permits an exact historical replay as a no-write operation only when header, count and the entire ordered event set agree; changed or incomplete replay is refused. CLI resume starts after the saved checkpoint and does not refetch all older events.

Earlier blocks can remain committed if a later block fails during the bounded pass. Inspect the retained checkpoint before retrying. This is atomicity per block, without an overall scan transaction or a process/distributed lease.

For an explicit public-data read, the observation database supports:

```sql
SELECT block_number, log_index, transaction_hash, payer, payee, token, amount
FROM observed_events
ORDER BY block_number, log_index;
```

Amounts are exact base-unit strings. The observer stores no signatures, raw signed transactions, private keys or API tokens.

## Canonical evidence and refusal

Before deciding that it is caught up, every pass checks network/genesis and rechecks the saved checkpoint against the provider. For each new block it checks parent continuity, captures a copied transaction list, requests only that router/event at that height, and validates emitter, block/transaction provenance, safe distinct log positions and transaction ordering. Multiple matching events from the same transaction are supported. All four topics and all data bytes must agree with a full ABI decode/re-encode. Formatted removed logs are rejected; ethers can normalize missing/null removal flags to false.

After validating a target’s logs, the observer samples the head again and rereads the target header and transaction list before the atomic append. A matching target with insufficient confirmation depth stops with the retryable unavailable diagnostic and retains earlier commits. Each target with valid logs incurs one extra head read, and the initial horizon sets the pass boundary. A changed canonical checkpoint or block linkage stops the pass with a fixed reorganization diagnostic, preserving prior observations. Missing or failing RPC evidence also stops without advancing the affected block. The CLI omits raw RPC/storage/configuration errors from its diagnostics.

Retain a refused observation database for review. This increment has no automatic rewind, deletion, replacement history, journal reversal or repair. Reusing a new database is an explicit new observation history, not proof that retained evidence has been reconciled.

## Compare one journaled payment

Use the existing financial RPC ledger and this observer's database to compare one canonical record ID. Supply the full lowercase `payer:paymentId` key returned by the payment API or copied from its receipt. Both paths must already exist; a bound financial ledger with a settled or journaled review record is required.

```powershell
$ledger = 'data/your-ledger.sqlite'
$observations = 'data/settlement-observations.sqlite'
$recordId = '<full canonical payer:paymentId key>'
npm run --silent compare:observation -- $ledger $observations $recordId
```

The command prints one public JSON report with `scope: "stored-public-evidence"`. It opens both explicit files read-only, captures separate read transactions, compares chain/genesis/router context and public transfer/inclusion fields, then closes its connections. It requires no RPC URL, API token or signer key and does not construct either writable Store, initialize a file, change statuses, rewind observations or repair journals. Missing, unjournaled or invalid local records and incompatible/invalid stored evidence produce a fixed refusal. `--help` prints usage without opening databases.

| Outcome | What the saved evidence supports |
| --- | --- |
| `match` | The logical payer/payment ID, public transfer fields and inclusion metadata agree. The report retains the financial status, including `review`. |
| `contradiction` | A saved observation or recorded-block hash disagrees with the journal. A present identity observation is compared even if the journal height falls outside the saved boundary. |
| `not-observed-in-recorded-block` | The saved block agrees with the journal, but its validated event set contains no matching payer/payment ID. This is not independent proof of an omitted chain event. |
| `outside-boundary` | No identity observation was found, and the journal is before the configured start, after the checkpoint or the observer has no checkpoint. |
| `no-recorded-block` | No identity observation was found and the journal height lies inside the saved boundaries, but that block record is absent. Boundary values alone do not establish coverage. |

The command exits 0 after a successful write for every valid outcome. Inspect `outcome` to interpret the report. Invalid arguments or evidence exit 1 before writing JSON and use a fixed diagnostic. A stdout write failure also exits 1 with a fixed output diagnostic on stderr. A failed pipe can retain bytes it already accepted, so consumers should check the exit code. Amounts and nonces remain exact strings. Journal block heights must be from 0 through 9,007,199,254,740,990, matching the observer's supported range. At most 10,000 events for the requested recorded block are accepted, with one bounded logical-identity lookup.

Reviewed source `ccbdd070211572ec16b8e513e13a07b28614d5c1` passed [live Besu CI `48785441672`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48785441672) with all 17 checks and all 15 job steps in a 387,607 ms scenario. Three actual comparison CLIs matched the genuine two EOA journals and settled wallet journal against independently receipt-validated public evidence, with both database projections/write versions, parent write count and mined nonce unchanged. Wallet policy was already revoked; these stored matches do not attest current authorization. The same source passed all 1,712 regular tests. [Live procedure and measured limits](NETWORK.md#stored-journal-comparison-acceptance).

Reviewed source `3c601a3aad178ff2ada655dcab1d8d5e1611e42d` passed [regular CI `48774363968`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48774363968) with all 1,712 tests, the complete 1,684-record prior title multiset plus 28 new controls, build, count and aggregate gate. The valid 10,000-event/extra-row refusal control took 2,795.125577 ms on Linux; actual CLI controls retained review status, zero RPC/private output and unchanged snapshots on success/refusal. Same-source [Besu compatibility CI `48774364000`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48774364000) passed all 16 existing checks; it runs normal observer writers and does not run this comparison command against Besu.

Read-only opens preserve database records; SQLite may still use WAL shared-memory sidecars for read coordination. These are two independently coherent snapshots, without joint atomicity across concurrent writers. The comparison validates saved public evidence and does not authenticate signatures/envelopes, recheck current chain truth or establish independent completeness. A matching reviewed posting remains reviewed. [Verification, source-bound CI and limits](../STATUS.md#read-only-journal-and-observation-comparison).

## Compare a bounded batch

Supply `--batch` explicitly, followed by both existing files and one through ten unique full lowercase record keys. The three-argument single-record form above remains available.

```powershell
$recordIds = @('<first full canonical payer:paymentId key>', '<second full canonical payer:paymentId key>')
npm run --silent compare:observation -- --batch $ledger $observations @recordIds
```

The command validates and copies the entire key list before opening either file. Uniqueness uses the full payer/payment-ID key; different payers may share a bare payment ID. All requested records share one read transaction per file. Core callers can use `compareObservationRecords` inside their own two existing snapshots; that API leaves transaction ownership with the caller.

One JSON object has `version: 1`, `scope: "stored-public-evidence"`, `mode: "batch"`, `recordCount`, all five `outcomeCounts` (including zero counts), and `records` in input order. Each record retains the single-record report shape and its own payment status, boundary, outcome and public evidence. Counts sum to `recordCount`; there is no aggregate settlement, amount or completeness verdict.

Every requested record must validate and both file connections must close successfully before output. A missing, unjournaled or corrupt later record refuses the whole command with the existing fixed diagnostic, exit 1 and empty stdout. Valid disagreements still exit 0. Complete serialized batch output, including its final newline, is capped at 24,576 UTF-8 bytes before any stdout write. Bounds are ten requested records and the existing 10,000-event target-block limit per record; the command does not promise an execution-time, input-byte or availability bound.

Reviewed source `a211d9a9a2407af7e15460495c7e0a8a1049a7ed` passed [regular CI `49001030033`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49001030033), all 1,718 tests and the aggregate gate, retaining all 1,712 prior successful titles plus six new batch controls. Seven actual batch invocations retained mixed outcomes/review, fixed later-record refusals with zero stdout and unchanged database evidence; ten maximum-field records measured 22,426 UTF-8 bytes including LF. Same-source [Besu CI `49001030186`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49001030186) passed all seventeen checks: three single processes and one batch matched the genuine two EOA journals and wallet journal, with batch output 5,484 bytes and both databases/mined nonce unchanged. Wallet policy was already revoked. [Full source-bound evidence and measured limits](../STATUS.md#bounded-saved-observation-comparison).

All read-only, retained-review and evidence limits above also apply. Each file has its own coherent snapshot; concurrent independent writers do not become jointly atomic. No current chain, wallet authorization, independently complete history or financial repair is inferred. [Batch verification and limits](../STATUS.md#bounded-saved-observation-comparison).

## Actual batch CLI snapshot control

A separate native SQLite test parks the actual batch CLI after its first record has read both file snapshots and immediately before the second financial lookup. While that same child remains alive with no stdout, existing parent writers commit a review status for the second journaled payment and append its ABI-conformant synthetic observation at block 6. Persistent independent readers witness both commits; subsequent unchanged-projection checks use a baseline captured after these intentional writes.

The released normal child must retain checkpoint 5 for both reports, with the second still settled and outside the saved boundary. A fresh uninstrumented child sees checkpoint 6 for both, the second payment in review and both saved events matched. Complete expected public reports and counts are built independently of the comparator. A separate test-only negative control deliberately replaces both read transactions after release; its mixed old/new report must differ from the retained-snapshot expectation, demonstrating that the oracle detects that regression.

Reviewed source `c39f8685dc793f441d4908e3fdc2c938181fbb17` passed [regular Linux CI `49004062981`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49004062981), all 1,720 tests and the aggregate gate. Both new cases passed in 756.724513/753.523194 ms; diagnostics retained four natural-zero children, old [5,5], deliberate renewal [5,6], fresh [6,6], both witnessed writer commits and unchanged after-writer projections/write versions/parent counters. The exact prior 1,718-title multiset was retained with both additions. The network workflow was not triggered by these native-test paths; the genuine seventeen-check Besu comparison evidence remains bound to source `a211d9a`/[run `49001030186`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49001030186).

The preload is test instrumentation with owned marker/release files and bounded process cleanup, without a production switch. This exercises the CLI's file-owned snapshots, separately from the caller-owned core snapshot test. It does not establish joint atomicity between independent writers, authentic chain inclusion/signatures, zero SQLite sidecar activity, arbitrary timing, crash/power-loss durability or an availability SLO. [Source-bound measurements and limits](../STATUS.md#actual-batch-cli-snapshot-retention).

## Besu acceptance procedure

The four-validator acceptance driver now includes three actual observer processes against a separate durable file: two known EOA settlement events, resume adding one wallet event, then repeat with zero new events. Each pass validates persisted public fields and receipt/journal provenance while preserving the financial snapshot, parent connection write count and mined relayer nonce. New empty blocks can advance a repeated pass; zero new events does not imply zero observation writes. Existing financial crash faults remain separate. On source `0d7a21896e8cf946e3626d444ac2590edb45a203`, [Besu run `47027828175`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47027828175) passed all 16 checks and all 15 job steps in a 324,521 ms scenario. Three naturally completed CLI processes added 2/1/0 events over [0,30), [30,47), [47,48), retained 2/3/3 events and persisted checkpoints 29/46/47. The last pass wrote one empty block while preserving all events; financial state and mined nonce remained unchanged around every pass. Same-source [regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47027828120) passed all 1,644 tests, retaining native batching/reorganization refusal and observation-store pre-COMMIT crash controls. [Procedure](NETWORK.md#settlement-event-observer-acceptance) · [Source-bound evidence and limits](../STATUS.md#besu-settlement-event-observer-acceptance).

## Actual CLI append crash control

A separate native development-EVM control now interrupts the actual one-shot CLI just before a two-event block commits. A test-only preload parks the writer after block/event/checkpoint writes. Independent read-only transactions must retain the complete prior projection both before SIGKILL and after confirmed close, before any replacement writer opens. A normal CLI resumes from the original checkpoint, commits both genuine same-transaction observations once, then a caught-up restart retains them without new block/event records or logical projection changes. The nonempty seeded financial record stays queued with its original signature/audit and no journal; mined native nonces stay unchanged. The earlier Store-level crash fixture remains a separate control. Both native CLI cases passed on Windows/Node 24.22.1 with strict typecheck; the new four-lifetime/one-SIGKILL case took 15,881.5964 ms. On reviewed source `c79d53938f1a75ae0b28499cb9159fd471073f22`, [regular CI `47031477321`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47031477321) passed all 1,645 tests and the aggregate gate; this new case took 5,263.366661 ms. Same-source [Besu compatibility CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47031477280) passed all 16 existing checks; that scenario runs normal observer processes and does not inject this observer crash. [Evidence and limits](../STATUS.md#actual-observer-cli-commit-crash).

The preload has no production switch, uses only fixed task-owned sibling files and emits an explicit public witness. Parent chain/provider survival, physical WAL flush/power loss, arbitrary timing and an observer crash on Besu remain outside this native control.

## Actual CLI in-flight block replacement control

A separate native development-EVM control now holds a genuine HTTP 200 log response after the actual CLI captures its target block header. While that response is held, a real snapshot revert and exact signed-transaction reinclusion replace the target block at the same height. Returning the original old-branch log bytes forces the same CLI to obtain a fresh contradictory header before append. It must exit naturally with the fixed reorganization diagnostic and retain the complete prior observation projection before a replacement writer opens.

Normal restart begins at that rejected height and records the replacement branch's two same-transaction events once. A fourth caught-up invocation adds no block/event rows or log query. The queued signed financial record, its complete logical projection, parent write count and mined native nonces remain unchanged around the observer phases. The fixture's direct revert/reinclusion is distinct from the observer, whose relay receives no transaction-send calls.

All five file cases passed locally on Node 24.22.1/Windows in 68,555.1168 ms, with strict TypeScript passing. Reviewed source `3587b1f1c5d60d67d0fc2ff047d2b0199ac3f481` passed [regular CI `48614750066`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/48614750066) with all 1,683 tests, build, count and the aggregate gate; the new case took 6,139.748153 ms on Linux. The Besu and extended-outage workflows were not triggered by these native-test/documentation paths.

This verifies an existing guard without changing production behavior or adding automatic repair. The retained checkpoint stays canonical; the uncommitted target changes during its log request. Surviving parent chain/providers, one development host, a bounded handshake and trusted RPC consistency remain explicit limits. [Actual measurements, source-bound CI and limits](../STATUS.md#actual-observer-cli-in-flight-block-replacement).

## Actual CLI duplicate-log refusal control

A separate native development-EVM control returns HTTP 200 with one genuine settlement log duplicated in a two-event block. A parent formatting probe proves ethers preserves the duplicate, and the actual first CLI separately receives the poisoned reply. It exits with the fixed invalid-evidence diagnostic after retaining only the clean block prefix, without a target block/event commit. A healed actual CLI resumes at the exact rejected height and commits both same-transaction observations once; a caught-up third invocation makes no log query and adds no blocks/events or logical observation changes. Fresh read-only financial snapshots, the parent write count and mined native nonces remain unchanged.

All four actual CLI/EVM cases passed locally on Windows/Node 24.22.1 with strict TypeScript; the new three-lifetime case took 6,597.2466 ms. Reviewed source `a56ee53e9ccfa67d395e8bcc788b95c583bc6e93` passed [regular CI `47606154567`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47606154567) with all 1,678 tests, build, count and the aggregate gate; the new case took 4,809.065179 ms on Linux. The Besu and extended-outage workflows were not triggered by this native-test/documentation change. This exercises the existing distinct-log-position guard and per-block persistence boundary, separately from transport outages and forced process termination. Coherent omissions or fabricated but self-consistent chain evidence remain outside the control, and no production behavior change is claimed. [Evidence and limits](../STATUS.md#actual-observer-cli-duplicate-log-refusal).

## Bounded history and log-query outage control

A separate actual-CLI development-EVM control now covers a stationary confirmed range [0,140), with two genuine two-payment batches at blocks 63 and 100. The first pass stops at the configured maximum of 64 blocks. A later HTTP 503 on the log query at 100 must retain the successfully committed prefix through 99 while leaving the failed block uncommitted. After explicit healing, the CLI resumes from 100, records the remaining history/events once and preserves all four observations on a caught-up repeat. A nonempty signed financial row remains queued unchanged.

Failure does not imply that the whole pass was rolled back: inspect the durable checkpoint and rerun the same configuration. This native control compares known public event/receipt fields and logical database snapshots; it does not establish independent completeness, prolonged operation or physical storage durability. All three native CLI cases passed on Windows/Node 24.22.1 with strict typecheck; the new history/outage case took 29,588.0516 ms. Reviewed source `13d376e544a0cd82d506d0343180a7ce8b76b936` passed [regular CI `47061512485`](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/47061512485), all 1,646 tests and the aggregate gate. This native case took 12,057.230875 ms, retaining checkpoint 99 after the HTTP 503 and recovering from 100 through 139 with four total events. No new Besu history/outage result is claimed. [Evidence and limits](../STATUS.md#bounded-observer-history-outage-recovery).

## Evidence boundaries

The native development-EVM test invokes the actual one-shot CLI across empty-block indexing, restart/resume, two real settlements sharing one transaction, a caught-up restart and an alternate-chain checkpoint refusal. Snapshot comparisons retain the financial database's schema, records and audit; its parent connection's write count remains unchanged. Separate native SQLite controls interrupt an actual append transaction before COMMIT, require exact rollback before reopening, then commit once and replay without writes. [Source-bound results](../STATUS.md#durable-settlement-event-observer).

Reviewed source `ecd72f1831001f8692c274ae663239c70d25db1e` passed all 1,644 regular CI tests, including the 46 new observation controls, strict typecheck, build and count. The actual CLI/EVM case took 5,890.941911 ms; the separate SQLite commit-crash case took 339.093653 ms. The same source passed the existing 15-check Besu financial scenario for compatibility; that scenario does not run the observer. [Regular CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46984828734) · [Besu compatibility CI](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/46984828483).

RPC block/log consistency is trusted observation, not independent authentication. Coherent omitted or fabricated logs, runtime contract attestation, hostile storage, arbitrary hardware/power loss, independent failure domains, long-running operation and automatic reorganization repair remain outside this increment. Checkpoint validation is a point check, not an atomic chain snapshot. The observer does not establish completeness of API journals, index ordinary token-transfer logs, prove wallet authorization from an event, or alter the existing financial settlement/reconciliation rules. Browser verification remains separate work.
