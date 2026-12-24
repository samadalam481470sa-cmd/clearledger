# ClearLedger

**Signed payments, on-chain settlement, and a reconciled transfer journal.**

[Public repository](https://github.com/samadalam481470sa-cmd/clearledger) · [![ClearLedger checks](https://github.com/samadalam481470sa-cmd/clearledger/actions/workflows/ci.yml/badge.svg)](https://github.com/samadalam481470sa-cmd/clearledger/actions/workflows/ci.yml) · [![Besu network checks](https://github.com/samadalam481470sa-cmd/clearledger/actions/workflows/network.yml/badge.svg)](https://github.com/samadalam481470sa-cmd/clearledger/actions/workflows/network.yml)

ClearLedger is a fintech engineering portfolio prototype built on EVM infrastructure. Its original application combines Solidity payment controls, a TypeScript settlement worker, SQLite accounting records, and a React operations dashboard. An attributed **Besu 26.10.1 source snapshot** is included under `upstream/`.

Demo USD has no monetary value, reserves, or redemption promise. This project is unaudited and has no banking integration. The consensus implementation is Besu's work; ClearLedger's original contribution is the payment application and its integration, tests, and documentation.

## Run the local demo

Requires Node.js 24+ and npm. Docker and a wallet extension are unnecessary for this mode. CI checks the exact reference versions in `.node-version` and `.npm-version`; see [toolchain pins and limits](docs/DEPENDENCIES.md#reference-ci-toolchain).

```sh
npm ci
npm run build
npm test
npm run demo
```

Open **http://127.0.0.1:4317**. The demo creates temporary wallets, starts a memory-backed EVM, deploys both contracts, provisions test currency, and submits three example payments. Use **New payment** for another signed transfer and **Reconcile** to compare journaled receipts with the chain. Demo state resets when the process stops.

On the original Windows workspace, `Start-ClearLedger.ps1` can use the Node runtime bundled with the desktop app. It requires installed project dependencies and does not change global software or shell profiles.

## Implemented behavior

- EIP-712 signatures bind payer, recipient, asset, amount, nonce, deadline, chain, and router.
- The demo dashboard opens the returned receipt after checking that the acknowledgement matches the submitted route, asset and exact amount. The demo reuses the original ID and amount when you retry an uncertain submission. [Demo replay](docs/API.md#retry-a-demo-payment-by-id).
- EOA and deployed ERC-1271 wallet authorization share one router view, checked at API acceptance and again at dispatch/execution. Wallet authorization can be revoked. Router upgrades require the matching ABI and deployed address. [Authorization behavior](docs/API.md#contract-wallet-authorization-and-retries).
- The payer approves a token allowance; a role-authorized relayer pays native gas and executes settlement.
- Payer-scoped payment IDs and nonces prevent replay on chain. Unique intent records and fingerprints make API retries idempotent.
- Token roles control issuance, account eligibility, maximum supply, and emergency pause.
- Router policy enforces allowed assets, per-payment caps, UTC-day payer limits, nonce cancellation, and pause.
- The router requires the payer’s token balance to decrease and the payee’s to increase by the signed amount. A mismatch reverts the token transfer and router state together. [Exact transfer behavior](docs/API.md#exact-token-transfer).
- Signed transaction bytes are stored before broadcast. Both retransmission and receipt processing require byte/hash coherence and a signed type 0/1/2 envelope matching the configured chain, relayer, router, zero native value and exact saved settlement calldata. Inconsistent evidence retains the reservation and nonce priority. [Recovery envelope limits](docs/API.md#recovered-transaction-envelope).
- File-backed recovery tests kill a real worker process at dispatch/finalization boundaries and verify that restart does not duplicate a transfer or journal row. Persisted broadcasts retain nonce priority even if the wall clock moves backward.
- Atomic Store transition guards reject conflicting lifecycle/journal updates, while exact repetitions preserve the existing audit history without duplicate entries.
- Native failures with top-level `ERR_SQLITE_ERROR` return a fixed HTTP 500 diagnostic without SQL/trigger details. Acceptance may already be committed when a later storage step fails; inspect history before retrying the original instruction. See [storage-error behavior](docs/API.md#sqlite-http-errors).
- Invalid queued records with no stored transaction reservation fail with a fixed diagnostic and retained evidence, allowing independent work to proceed. Any queued raw/hash reservation blocks new allocation and cannot be overwritten or discarded through Store mutations. See [queued integrity](docs/API.md#invalid-queued-authorization).
- Controlled HTTP-proxy tests verify retry after 503 responses, dropped connections, silent transport timeouts, and a lost response after upstream transaction acceptance. RPC-mode HTTP exchanges have a configurable timeout. Upstream errors classified as `BAD_DATA` receive a fixed redacted HTTP 503 response. [RPC error behavior](docs/API.md#rpc-error-responses).
- RPC startup binds each database to its chain, genesis, router and relayer identity. Incompatible deployments and nonempty unbound legacy databases are refused; review [database context guidance](docs/API.md#rpc-database-context) before changing deployments.
- The durable RPC CLI awaits a bound loopback listener before worker dispatch. A refused port preserves existing payment, audit and journal records; cleanup closes Store before releasing ownership. Earlier schema/context initialization can still write. See [listener readiness](docs/API.md#rpc-listener-readiness).
- RPC startup also acquires exclusive ownership of its canonical local database file before opening the ledger or starting HTTP/dispatch. A second cooperating CLI refuses startup; process exit permits restart without deleting the persistent SQLite lock sidecar. Separate databases sharing a relayer key still require operator coordination; see [ownership limits](docs/API.md#rpc-database-ownership).
- Exactly one matching settlement event, the configured confirmation count, and unique transaction membership at the receipt index are required before the transfer journal is finalized. The event's transaction hash, block hash, and height must agree with its receipt; a conflicting event for the same payer and payment ID preserves the broadcast reservation for retry.
- Reconciliation checks saved authorization, signed bytes, receipt identity, transaction position, settlement event and journal. Known local journal contradictions flag review before RPC, with the original evidence retained. It distinguishes newly flagged records from all outstanding reviews, including unjournaled payments. Inconclusive missing-RPC evidence can return a retryable HTTP 503. [Reconciliation scope](docs/API.md#reconciliation-integrity).
- Payment and journal APIs support bounded cursor pages, and exact integer transfer-volume totals are grouped by asset. Required missing postings, orphan/out-of-status journals, or malformed included journal tokens/amounts make the whole totals report unavailable; the dashboard clears cached totals/counts rather than showing partial or zero values. See [totals integrity](docs/API.md#journal-totals-integrity). Reconciliation scans all settled pages rather than a recent-record cutoff.
- The totals reducer validates runtime payload shape before reading API data. Malformed structures, duplicate assets and invalid integer fields clear cached totals and show the fixed integrity warning instead of throwing during dashboard rendering. This is covered at reducer/server-render level; mounted browser interaction remains unverified. [Verification and limits](STATUS.md#malformed-dashboard-totals-payloads).
- Dashboard-wide settled and review counts also reject per-asset values whose sum exceeds JavaScript's safe-integer range. This avoids displaying a rounded count while preserving exact per-asset base-unit strings. [Verification and limits](STATUS.md#dashboard-aggregate-payment-count-overflow).
- Invalid stored authorization data remains visible in history with a fixed warning and retained record/transaction metadata. Dashboard rows and receipts show placeholders for unavailable amounts or routes; reads do not repair financial records. See [nullable payment records](docs/API.md#invalid-stored-payment-data).
- A React dashboard browses payment and transfer-journal cursor pages, shows settled/review volume separately per asset, and exposes receipt snapshots, block data, and recent local audit events. Chain-scoped configured metadata enables exact decimal display; unknown assets or metadata failing frontend display checks keep raw base units. Startup validates address checksums; the frontend checks nonzero address syntax without EIP-55 validation. An older demo can format its known token only when the registry is absent; present empty/invalid registries disable that fallback. See [metadata behavior](docs/API.md#asset-display-metadata). Receipt snapshots label missing stored transaction and block values explicitly. [Receipt evidence](STATUS.md#receipt-labels-for-missing-stored-evidence).
- Overview API responses are checked at runtime for the fields the dashboard dereferences, including payment, journal and audit collections/rows. A malformed response becomes a fixed refresh error while the last valid overview remains visible instead of reaching React rendering. Reducer and server-render tests cover representative malformed records. [Evidence and limits](STATUS.md#malformed-dashboard-overview-responses).
- Explicit dashboard reconciliation has a 60-second response deadline. A timeout frees the action and warns that the server may still finish; review history before retrying. It does not cancel or roll back the scan. [Evidence and limits](STATUS.md#dashboard-reconciliation-response-deadline).
- Dashboard pages, overview and totals use 15-second client deadlines. Stalled responses retain the last received data and expose a retryable error. [Page deadline evidence](STATUS.md#dashboard-page-response-deadline) · [Resource refresh evidence](STATUS.md#dashboard-resource-refresh-deadline).
- After a successful initial overview, per-asset totals refresh independently of later overview RPC failures or stalls, using the last successful chain/router context and metadata. See [refresh verification](docs/VALIDATION.md#independent-dashboard-refresh).
- An actual RPC CLI commit-boundary crash test verifies rollback of uncommitted finalization writes and autonomous recovery of the original transaction. [Instrumentation and limits](STATUS.md#actual-cli-finalization-commit-crash).
- A standalone settlement-event observer commits confirmed blocks and events with an atomic SQLite checkpoint, resumes after restart and refuses a replaced canonical checkpoint. It uses a separate database and no signer; financial journals and statuses are untouched. [Run one bounded pass](docs/INDEXER.md).
- An explicit offline command compares one journaled payment or a batch of up to ten unique records with saved event observations using read-only database snapshots. It distinguishes agreement, contradiction, observer boundaries and missing block records while retaining any review status. Batch output preserves input order and separate outcome counts. [Compare saved records](docs/INDEXER.md#compare-a-bounded-batch).
- A native actual-CLI control now verifies that an in-progress batch retains its two file snapshots across independent writer commits, while a fresh batch sees the new review and observations. A test-only transaction-renewal negative control demonstrates that the oracle detects replacement snapshots. [Snapshot control and limits](docs/INDEXER.md#actual-batch-cli-snapshot-control).
- The four-validator acceptance driver invokes three single-record comparison commands and one three-record batch for the genuine EOA/wallet journals, checking complete public reports and unchanged database evidence. [Live comparison procedure and limits](docs/NETWORK.md#stored-journal-comparison-acceptance).
- Oversized unfinished uploads close their connections after the fixed 422 response, allowing graceful listener close without client EOF. [Upload connection verification](STATUS.md#oversized-upload-connection-closure).
- Dashboard directory requests complete with fixed 404 responses; regular asset bytes and security headers are preserved. [Static response verification](STATUS.md#dashboard-static-file-responses).
- The four-validator Besu QBFT acceptance checks cover EOA and contract-wallet settlements, progress with one validator stopped, pending transactions with two stopped, recovery of the original reservations, queued wallet revocation and final node agreement.

## Repository

| Path | Responsibility |
| --- | --- |
| `contracts/` | DemoUSD and SettlementRouter, with an attributed signature-check adaptation |
| `src/` | API, durable journal, EVM adapter, settlement worker, separate event observations |
| `web/` | React dashboard |
| `tests/` | EVM, accounting, recovery, and HTTP integration tests |
| `scripts/` | Compilation, build, demo, network setup, event indexing, counting |
| `network/` | Four-validator Besu development configuration |
| `docs/` | Architecture, API, security, validation, provenance |
| `upstream/besu-26.10.1/` | Besu release source with original LICENSE and NOTICE |

## Verify

```sh
npm run typecheck
npm test
npm run build
npm run source:count -- --check
```

Regular GitHub CI runs two independent native Node test shards with file concurrency one in each job. The existing `verify` status waits for both shards and fails unless their combined result is success; matrix fail-fast is disabled so a failure in either shard does not cancel the other. Each shard job retains the pinned toolchain, fresh install, vendored-source verification, typecheck, build and source-count checks. The local `npm test` command still runs the full suite serially. This partitions test files rather than imposing a per-test time limit or guaranteeing balanced runtimes.

A native actual RPC-CLI control now covers a journaled settlement removed by a real development-chain reorganization. Reconciliation retains its original journal and signed evidence under review, survives a controlled post-review process crash, and returns the same review on replay. Journal-derived review volume remains distinct from current chain balances. The control passed local checks and completed regular CI. [Verification and limits](STATUS.md#finalized-settlement-review-after-reorganization).

The results below belong to the stated source revisions. Documentation-only commits can follow those revisions. A native actual-CLI observer control now holds genuine old-branch logs while their block is replaced, requires a fresh contradictory header to refuse the uncommitted block, then resumes the replacement branch once. The control passed local checks and completed regular CI; see [measurements and limits](STATUS.md#actual-observer-cli-in-flight-block-replacement). The live CLI in-flight receipt reorganization control passed locally and in completed regular CI. [Control and limits](STATUS.md#actual-cli-in-flight-receipt-reorganization). The monotonic quota clock correction passed local HTTP controls and completed regular/Besu CI. [Control and limits](STATUS.md#monotonic-http-quota-windows). Local controls and completed regular CI cover the native actual-CLI duplicate-log refusal/heal case. [Control and limits](STATUS.md#actual-observer-cli-duplicate-log-refusal). Early RPC numeric validation passed local controls and completed regular/Besu CI. [Control and limits](STATUS.md#early-rpc-numeric-configuration-validation). Stored receipts now offer explicit record-ID copying with a selectable manual fallback and bounded feedback. Controller/render checks passed; actual browser clipboard interaction remains unverified. [Evidence and limits](STATUS.md#receipt-record-id-copying).

| Verification | Reviewed source | Completed evidence |
| --- | --- | --- |
| Regular Linux suite | `56d9604` | All 1,745 tests passed (1,298 + 447), including four fixed-price confirmation and reconciliation controls. Both shards verified provenance, the pinned toolchain, fresh install, strict typecheck, the 38-module dashboard build and source count. The aggregate gate passed. [CI run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50515879542) · [Evidence and limits](STATUS.md#fixed-price-receipts-and-block-base-fees) |
| Four-validator Besu | `56d9604` | All 17 steps passed. The 300,276 ms acceptance scenario passed all 17 checks, including autonomous recovery, reconciliation of three journals and matching offline comparisons of stored evidence. [CI run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/50515879519) · [Evidence and limits](STATUS.md#fixed-price-receipts-and-block-base-fees) |
| CLI crash and rollback recovery | `86460563` | The CLI recovered the original signed reservation after a controlled Ganache rollback, then settled two payments on the final chain with two journals and reconciliation 2/0. [Evidence](STATUS.md#cli-recovery-after-a-rolled-back-settlement) |
| Extended receipt outage | `5115d1e` | With 401 historical settlements, sixteen frozen continuations survived abrupt CLI restart and two 7.5-minute minimum windows: 972,636 ms active and 2,560 authenticated HTTP 200 burst responses. All three capped overview/oldest-lookup controls passed. Healing retained 403 journals, seventeen fresh pages, 1,209 audits and reconciliation 403/0. The nominal rate stayed 153.6 requests/minute. [Dedicated CI run](https://github.com/samadalam481470sa-cmd/clearledger/actions/runs/49196529647) · [Evidence and limits](STATUS.md#longer-extended-receipt-outages) |

The dedicated outage workflow runs when its own definition or the outage test changes. Other source revisions can use manual dispatch. Its extended profile requires two 7.5-minute minimum active windows, 401 historical settlements, 16 frozen continuations and 64-request bursts every 25 seconds, with recovery to 403 postings required. Earlier completed measurements retain their stated source revisions. The nominal average is 153.6 history requests/minute, below the former 192, with more historical data and twice the burst size. The regular suite retains 101 historical settlements, four continuations and 16-request bursts about every five seconds, producing 103 postings. The receipt-route fault leaves the parent with direct chain access. Active observation excludes historical setup, rate-bucket cooldown, startup and restart downtime. The table records completed evidence at its stated revisions. [Outage procedure and limits](docs/API.md#recovery).

The network checks use one host and a test contract wallet. Browser layout, mounted interactions and accessibility remain unverified because browser-origin access was denied. Longer load tests, arbitrary partitions, independent-host failures and production operation remain future work.

Detailed regression results and earlier failures retain their original source revisions in [STATUS.md](STATUS.md) and the [validation record](docs/VALIDATION.md). Dependency maintenance and remaining audit findings are tracked in the [dependency record](docs/DEPENDENCIES.md).

## More than 100,000 source lines

The [machine-readable count](docs/source-count.json) records **654,965 nonblank source lines**, including comments and tests.

| Source area | Files | Nonblank lines |
| --- | --- | --- |
| ClearLedger application area | 176 | 32,053 |
| Attributed Besu snapshot | 4,484 | 622,912 |
| Combined | 4,660 | 654,965 |

Package installs, lockfiles, JSON, documentation, generated output and databases are excluded. Application-area counting includes the clearly attributed OpenZeppelin-derived signature-check adaptation. Application code is MIT-licensed. Besu and dependencies retain their own licenses, and the consensus implementation belongs to Besu. [Provenance and licenses](docs/PROVENANCE.md).

The dashboard's exact per-asset totals now fail closed when live settled journal records at one block height disagree on block hash. Existing review records retain separate totals. This checks consistency among stored postings; it does not select a canonical chain branch or repair reorganized journals. [Verification and limits](STATUS.md#conflicting-settled-block-branches-in-asset-totals).

The standalone Besu workflow checks the pinned vendored source tree and recorded source count before generating validator keys or starting Docker, including manual dispatch. The financial acceptance scenario remains seventeen checks. [Provenance preflight and limits](docs/NETWORK.md#source-provenance-preflight).

## Four-validator development mode

Requires Docker Compose:

On Linux, set the container UID/GID to the generating user's identity before these commands, as shown in the [network guide](docs/NETWORK.md), so private key permissions remain restricted.

```sh
npm run network:generate
docker compose -f network/compose.yaml up -d
npm run network:verify
```

`network:verify` deploys test contracts, binds its empty file-backed ledger and settles 125 dUSD. With validators 3 and 4 stopped, a 37.5 dUSD payment retains its original reservation across two unresolved CLI SIGKILL faults and two independent 20-second no-quorum windows. After quorum returns, direct peers prove canonical inclusion at depth two while a selective proxy withholds successful receipts and the local checkpoint remains broadcast. CLI3 is killed before receipt delivery. Instrumented CLI4 then binds its listener without a health probe; ownership and the exact checkpoint precede receipt release. It pauses before SQLite finalization COMMIT, showing two journals/six audits while an independent reader still sees one/five. Confirmed SIGKILL and exact rollback precede normal CLI5 recovery of the same raw/hash once, two journals/six audits and reconciliation 2/0. Its final stop is cleanup, separate from the four faults. Parent providers remain alive and later wallet phases are manually driven. [Finalization boundary, evidence and limits](STATUS.md#besu-finalization-commit-crash).

A later 12.5 dUSD contract-wallet payment undergoes a second two-validator stop and recovery. The script then checks queued wallet revocation, three journals, recipient balance 175 dUSD and wallet balance 87.5 dUSD, followed by four-node state agreement. Both restoration polls share a 600-second script deadline. [Network procedure and measured limits](docs/NETWORK.md).

For reusable development-account deployment, run `npm run network:deploy` after the chain is healthy. Docker acceptance was verified on GitHub Actions Ubuntu.

The generator refuses to overwrite existing `network/generated/` keys. Four validator containers stay on an internal network; a fifth, non-root RPC gateway publishes only host-loopback ports 8545–8548 and has no key mounts. Read the [network guide](docs/NETWORK.md) before using this mode. The four validators still share one host and are not independent failure domains.

## External development RPC

Deploy the contracts, configure the environment variables in [API.md](docs/API.md), then run `npm start`. This mode persists to `data/clearledger.sqlite` by default and has no demo signing or bootstrap endpoints.

Run **one service instance per relayer key and database**. There is no distributed worker lease. Review [architecture](docs/ARCHITECTURE.md), [security boundaries](docs/SECURITY.md), and the [roadmap](ROADMAP.md) before extending it.

For a recruiter walkthrough, see the [portfolio guide](docs/PORTFOLIO.md).
