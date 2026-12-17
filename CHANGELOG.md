# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.5] - 2026-12-17

### Changed

- The suite expects Bitcoin chain-era attestation responses to be unarmed on mainnet.

## [1.0.4] - 2026-12-15

### Changed

- The vendored coin files carry the BTC 980,200 and DOGE 6,498,500 mainnet genesis and its hashes.

## [1.0.3] - 2026-12-14

### Changed

- A required federation leg fails when its prerequisites are missing instead of passing silently.
- The attestation drills deliver responses by the route their era names and bind them on chain.
- Suite title maps record exact failing titles and exit 3 when a Mocha run fails.
- The venue gate pins the stack compose file, and node-proof fails without its RPC URL.

### Fixed

- The getNewAddress helper returns Buffer keys again after the bip32 5 upgrade.
- The hub-failover drill skips when docker is not usable.

## [1.0.2] - 2026-12-10

### Changed

- Move the release to version 1.0.2.

## [1.0.1] - 2026-12-06

### Changed
- The staged lockfile snapshot records the xchain-sdk 1.0.1 sibling version.

### Fixed
- cross-spawn is overridden to its patched 7.1.2 release.

## [1.0.0] - 2026-12-05

### Added
- Armed parity fixtures and vendored pins are aligned with the mainnet gates.
- The coin registry is re-vendored for the mainnet genesis re-pin.

### Changed
- Partial-burn bridge rail cases and rail-run verdict records are added.
- Multichain explorer rehearsal ports are routed.
- GAS bridge bootstrap is verified on the native metering rail.
- Live native EXECUTE metered gas coverage is added.
- Multipart file rails cover streamed 300-part files and P2PKH publishing.
- Offer list armed cases and the token and base full drive runner are added to the rail.
- Barrier family tests use fresh indexers and a shared indexer tip wait.
- Mirror pending, hub failover and venue transfer helpers and many long suites are split into smaller files.
- The workflow pins the current Node 22 release.
- Contributions route to develop, and master is guarded against non-release pull requests.

### Fixed
- Metered EXECUTE quotes go through the exact fee quote route, and the keyless refusal is asserted.
- The unarmed native metered gas rail is skipped.
- The staged sibling lock is refreshed before the image install.
- Hub failover port offsets are guarded.
- The mirror driver honors the rail stack kind.
- DOGE outputs above 2^53-1 sat are spent correctly in simple transactions.
- Funding transactions get 60 seconds to reach the node, and funding retries on transient miner errors.
- The native fee floor is raised to the DOGE dust threshold.
- Stake teardown re-reads after settle and fails only on lost keys.
- Isolated rail runs stay off the shared rail and on their own hub database.

### Security
- Credentials are redacted from connector error logs.
- Nested secret fields and URL credentials are redacted in harness logs.
- Dependencies are updated for published security advisories, including bitcoinjs-lib and tiny-secp256k1.
- A scheduled dependency audit workflow is added.

## [0.21.0] - 2026-09-29

### Added
- Added a testnet cross-chain settlement runner with GAS funding and per-suite bridge rail scripts.
- Added ANCHOR v3 vector parity coverage.

### Changed
- Accepted mirror barriers held by the configured grace period.

### Fixed
- Improved oracle replay diagnostics for validator weight resolution disagreements.
- Seeded the settlement price before each FIAT dispenser create.

## [0.20.1] - 2026-09-23

### Changed
- Expanded activation, mixed-hub, bridge-rail, and attest-mirror coverage with condition-based waits and clearer failure diagnostics.


## [0.20.0] - 2026-09-17

### Added
- Added acceptance coverage for mirror-admission and anchor-attestation barriers across live, replay, flag-day, parity, and second-chain cases.
- Added end-to-end token-bridge and policy-inheritance rail suites for regtest.

### Changed
- Each test chain now uses its own fee destination.
- DOGE cross-settle setup is seeded from the disclosed mirror topology.
- Bridged-gas tests resolve the hub relay-margin table from the sibling checkout.
- Bridged-gas tests wait for the relay margin while both chains idle-mine.

### Fixed
- Action drills follow the relocated writer-leg resolver.
- Database helpers no longer expose the unused `sqlPath` field.
- Barrier drills wait for required state instead of fixed delays.
- Replay drives safely serialize database rows that contain BigInt values.

## [0.19.0] - 2026-09-16

### Added
- The settle path is drilled across the hub and indexer canonicals, signing with one and verifying with the other.
- The full distribution rail is drilled from a mint through a lock to an airdrop.

### Changed
- Gas is funded off Bitcoin by bridging instead of issuing locally, since a broadcast gas issue is refused off Bitcoin.
- Every direct gas mint is routed through a chain-aware helper and helper ticks are lifted above the namespace floor.
- Restructured under the platform code-structure standard (feature directories, snake_case files, split test suites, restored comments).

## [0.18.0] - 2026-09-11

### Added
- `XChainHubConnector` cross-checks the hub-served coin consensus hashes against the vendored registry and logs any disagreement.

### Fixed
- The field round-trip golden vectors are regenerated from the indexer-derived encoding and alias discovery is fixed, clearing three pre-existing failures.

## [0.17.0] - 2026-09-10

### Added
- The AT5 oracle barrier drill grades live blocks against the barrier's own inputs and clock, aligns verdicts on tx_hash, and stops on verdict comparisons rather than block count.
- A federation drill drives a degraded ARCHIVE attestation round across two validators, and anchor acceptance targets the v0 bundle with the v1 archive head.
- The attest-mirror AT5 run seats a key the harness cannot sign for, and the llm pre-check judges the credential the hubs will actually receive.

### Fixed
- Every deployed contract fixture carries `meta` for the CONTRACT_META_REQUIRED flag day, and the seed contract pin moves to its new hash.
- The staged sibling snapshots recorded in the lockfile track the versions the siblings carry.
- The hub-topology coherence guard keys on the indexer's disclosure rather than on a read equalling local.
- The history scrub exempts a pre-scrub backup ref, the manual twin of the filter-branch backup.

## [0.16.0] - 2026-09-08

### Added
- `.env.example` documents the hub database reach (`HUB_DB_*`) and `HUB_SOURCE_DB_NAME`, the hub's own database the fee helper seeds so oracle prices survive an indexer reset.
- A venue tool (`venue:age-rollcall-absences`) that drives ROLLED epochs with every roster source present until a stale roll-call absence leaves the streak window, so the roll-call suites can run again without a chain reset.
- Drills for the zero-confirmation attestation flip (serve at the tip, re-mine, headroom, applier fall-through, flag day) with a mirror-row injector, and a roll-call gates drill that publishes v1 roll calls and checks the rules-aware attestation set.
- `npm run stage:siblings` symlinks the sibling `xchain-sdk`/`xchain-hub` checkouts into the gitignored vendor dirs when they are empty, so `test/sdk/**` loads without a hand-set `NODE_PATH`; opt-in only, since CI stages real snapshots into the same dirs.
- Native-fee price seeding also writes the hub's own `price_snapshots` when `HUB_SOURCE_DB_NAME` names it, so seeded oracle prices survive an indexer reset and a replay can reproduce a native-fee block.

### Fixed
- The hub-topology coherence guard keys on whether the indexer disclosed a hub database, not on the read target equalling the indexer database, so the replay-safe price seed works on a regtest stack whose mirror lands in the indexer database.
- The roll-call venue refuses epochs the DOGE side already holds rows for above the BTC tip (a BTC-only reset leaves the old chain's rows in place), and the publish-path drills read a published roll call by field name so v1 wires are not misread at v0 offsets.
- The roll-call gates drill publishes its short-list actions before the rank-ladder climb, reads the capability set only at indexed heights, and counts staking sources through the stake-weights read instead of a field the validators read never carried.
- Drills for order-independent chunked DEPLOY assembly: an out-of-order group in one block, pieces across blocks in reverse, duplicate assemblers and carriers, and a rollback of the completing carrier followed by a reordered replay.
- `npm run venue:seed-attestation` seeds the attestation roster on a reset regtest chain, staking only keys the harness can derive and reserving the roll-call roster it must never spend.

### Changed
- The staged hub and SDK snapshots record 0.16.0, the train both siblings ship in.
- The staged SDK snapshot records 0.15.3, the version the sibling carries since its hotfix.
- The staged SDK snapshot records 0.15.1, the version the sibling carries since its hotfix.
- The staged hub snapshot records 0.15.2, the version the sibling carries since its hotfix.

## [0.15.0] - 2026-09-07

### Added
- The ATTEST response-mirror acceptance venue: five real hubs and two mirror-fed indexers, a per-table mirror fault injection, and the AT0 to AT6 drills with a shared staking prologue and wedge-clearing waits.
- The ROLLCALL acceptance suites drive eviction, rollback, cooldown re-entry and the publish paths on a shared two-chain regtest venue, with a seeding tool and an outsider-clearing tool.
- Responsible-set widening is driven on a chain from both sides of the ladder, and the ATTEST per-block and per-contract admission caps are driven live.
- Capability and contract slashes are asserted to release escrow, and capability slash coverage aligns with the buried snapshot height.
- Template DEPLOYs route through the size-aware chunked path, and chained MINTs from one address are pinned to distinct transactions.
- A swallowed wait fails instead of passing on a missing row, and CI lints for the pattern.
- Fixture stakes are now released when a run ends, so a run leaves the venue's capability set no larger than it found it.
- The suite reports, and can fail on, any staking key a run leaves behind in the shared venue.
- A gate that fails any hand-built STAKE broadcast which bypasses the release ledger.

## [0.11.0] - 2026-08-25

### Changed
- Clarified in the README that Bitcoin, Litecoin, and Dogecoin are the coins the platform runs today, not the definition of the platform.

### Fixed
- Updated the BTC mainnet reward pool address in the vendored coin bundles.
- Corrected the vendored coin bundles' fee-destination comment to say the override is regtest-only.
- Re-pinned the BTC, LTC, and DOGE testnet genesis heights to match the platform's fresh testnet genesis.
- Corrected the NODEPROOF documentation to describe the reward-only validator model.

## [0.10.0] - 2026-08-22

Joins the platform version stream. This component moves from `0.3.9` to
`0.10.0`. **The number is higher but nothing was skipped**: the platform stream
names the train a component shipped in, and this component shipped in v0.10.0.
Versions below this line are its own legacy stream and are not comparable.

### Changed
- Adopted the platform version stream, so the version now matches the `v0.10.0` train tag.
- Sibling checkouts resolve at the release branch when CI builds a release PR, so a train's version bumps are visible to the staged-snapshot guard.

### Fixed
- The staged lockfile snapshot records the train's `xchain-hub` version rather than a superseded one.
- The state-commitment conformance probe carries `doQueryStrict`, which the follower's read path moved to; it previously failed on every coin.
- The batch cost-weighting pair is gated on segwit support, so it no longer attempts a native-segwit address on Dogecoin.

## [0.3.9] - 2026-08-13

### Fixed
- `bin/seed-contract-state.js`: read the deployed contract's index from every `actionWaiter` settle shape and verify it against the explorer before recording it.
- `bin/seed-contract-state.js`: count live contract keys from the paginated read's total instead of the returned page, with an iteration ceiling and a no-progress brake.
- `bin/seed-contract-state.js`: drop a non-existent field from the gas ISSUE and refuse in preflight when the seed contract exceeds the inline DEPLOY budget.
- `bin/contracts/spvSeed.js`: trimmed the contract source so it fits one inline DEPLOY.
- `bin/seed-contract-state.js`: refuse LTC/DOGE up front, since their native-coin protocol fee would get the seed action rejected.

### Added
- `test/unit/seedContractStateHelpers.test.js`: pin the seed tool's parsing helpers against the real settle shapes.
- `bin/seed-contract-state.js` and `bin/contracts/spvSeed.js`: seed a live chain with real contract state ahead of its armed activation height.
- `test/unit/spvSeedContract.test.js`: run the seed contract under the real VM and BTC gas schedule.

### Fixed
- `test/actions/xchainPriceDerivation.test.js`: render drill prices as strings so the ORDER wait predicate can bind them.
- `test/actions/xchainPriceDerivation.test.js`: page the hub price-snapshot endpoint to exhaustion so newer rounds stay visible on a busy venue.
- Added a CI workflow with a coin-registry drift-guard job (the repo previously had no CI at all).

### Added
- `test/actions/xchainPriceDerivation.test.js`: prove a native fee priced off the derived XCHAIN/USD via the on-chain consensus path, bypassing the wall-clock-anchored preflight quote.
- Every XCHAIN/USD seed site is now suppressible via `XCHAIN_E2E_NO_PRICE_SEED`, enforced by `test/unit/xchainPriceSeedGuard.test.js`.

### Added
- `test/federation/multiHubLlmOutage.test.js`: LLM attestation outage drills covering throttled error publication, mid-window recovery, leader rotation, the model fallback ladder, and the hard-kill backstop.
- `test/sdk/dexCrossRoyaltyLive.sdk.test.js`: live multi-hub royalty drill asserting the guard legs ride the signed match and the proceeds leg settles the split.
- Cross-chain royalty parity suite pins the vendored activation map against the canonical source.
- Hub connector sends an API key header when configured, so suites run against keyed hubs.

### Fixed
- `test/sdk/dexDogeSetup.js`: anchor oracle price seeding to the later of chain tip time or wall clock so seeds pass the freshness gate on an idle chain.
- Regenerated the field-level golden vectors, re-pinning several action formats and adding coverage for previously-unpinned ones.

## [0.3.8] - 2026-06-20

### Fixed
- Corrected the Litecoin dust threshold across the codebase and test suites.
- `test/sdk/messaging.sdk.test.js`: replaced the stub MESSAGE case with a real round-trip through the SDK's send/encrypt/decrypt path.
- `src/XChainHubConnector.js`: record per-endpoint failure details so multi-endpoint outages give actionable diagnostics.
- `src/XChainHubConnector.js`: surface a degraded status instead of masking it as fully unreachable when a live hub's DB pool is down.
- `src/XChainHubConnector.js`: unwrap the hub's config envelope correctly, fixing a crash with no diagnostic.

### Added
- `test/regression/xcallDeliveryLag.regression.test.js`: regression guard proving the hub's cross-chain call margin prevents live/replay divergence under a delivery lag.
- `test/integration/multiHubGovernanceCapReload.integration.test.js`: federation guard asserting every hub, not just the tally leader, converges on a governance change.
- `test/e2e/02-transaction-pipeline.e2e.js`: added a large-payload segwit case and an over-length payload rejection case.
- `test/e2e/03-chain-specific.e2e.js`: added chain-gated cases for Litecoin MWEB and Dogecoin AuxPoW headers.
- `test/transactionHelper.js`: the two-transaction reveal flow now also drives P2WSH, not just P2SH.
- Added JSON-RPC connectors for the decoder and explorer services, pinged during bootstrap so a crash surfaces immediately.
- `test/actions/attestation.test.js`: coverage for retryable attestation response statuses and late recovery to fulfilled.
- `test/sdk/misc.sdk.test.js`: assert the SDK status call exposes decoder tip and lag per coin.

### Changed
- Renamed `INDEXER_HOST` to `INDEXER_URL` to match the naming convention used by every other service.
- Pinned several dependencies to exact versions for a reproducible install tree.
- Migrated the remaining HTTP client usage to a single library across all service connectors.
- A connector's `ping()` now returns false on any network error instead of throwing, matching every other connector.
- Aligned a dependency range and a version floor to match the rest of the platform.
- Updated the SWEEP schema handling to match the current wire format.
- The contract code-size drift guard now also checks the indexer and VM isolate limits against the canonical protocol constant.
- The mainnet ingest floor now matches the encoder and decoder.
- Dependency installs are now reproducible: the lockfile is committed and the Docker image installs from it.
- `test/e2e/02-transaction-pipeline.e2e.js`: added a live bare-multisig encoding case with a real compressed public key.
- Added a `health()` wrapper for the indexer connector.

## [0.3.7] - 2026-05-28

### Changed
- `db.js`: simplified an error-logging path to a single structured call.

## [0.3.6] - 2026-05-28

### Security
- Raised the minimum `axios` version to close a credential-injection/request-hijacking vulnerability on clean installs.

## [0.3.5] - 2026-05-28

### Security
- Pinned `qs` to remediate a denial-of-service vulnerability.

## [0.3.4] - 2026-05-28

### Fixed
- `cryptoHelper.getNewAddress()` now returns the wallet's stored mnemonic, fixing a null return on subsequent calls.

## [0.3.3] - 2026-04-06

### Changed
- Moved the coverage badge to its own line in README.md for cleaner formatting.

## [0.3.2] - 2026-04-06

### Changed
- `README.md`: expanded from a minimal stub to a full component README matching platform conventions.

## [0.3.1] - 2026-04-06

### Added
- Regression test suite covering critical test-framework infrastructure.
- A three-tier execution model for per-commit, merge-gate, and full regression runs.

## [0.3.0] - 2026-04-07

### Added
- Mutation testing infrastructure to assess test suite defect-detection capability.
- A mutation report generator producing per-file scores and survived-mutant details.

## [0.2.9] - 2026-04-06

### Added
- Chaos engineering test suite targeting test-infrastructure resilience.
- Shared chaos helpers module with mock connection/pool factories and global save/restore utilities.

## [0.2.8] - 2026-04-06

### Added
- Performance testing framework with a custom Mocha reporter, poll instrumentation, and a CI gate.
- A performance metrics collector for bootstrap phase timing and poll tracking.
- Poll instrumentation across every polling method in `src/db.js`.
- Bootstrap phase timing in `initialCheck.test.js`.
- A CI performance gate checking suite time, per-test max, peak memory, and poll overhead.
- A markdown report generator for slowest tests, bootstrap breakdown, and memory trend.

## [0.2.7] - 2026-04-06

### Security
- Masked RPC and database credentials in diagnostic output.
- Removed a log statement that exposed private keys to stdout.
- Added a mainnet guard so the suite refuses to run against mainnet without an explicit opt-in.
- Redacted full transaction hex from logs, showing only length.
- Zeroed out private keys and seed buffers in teardown.
- Closed the database connection pool in teardown to prevent resource leaks.
- Removed verbose error logging that could leak connection details.
- Stopped baking `.env` into Docker image layers; credentials are now passed at runtime.

### Removed
- Unused hardcoded credential constants from `cryptoHelper.js`.

### Fixed
- Resolved dependency audit vulnerabilities via override pins.

## [0.2.6] - 2026-04-06

### Added
- Fuzz test suite using property-based testing for database filters, action messages, connectors, crypto inputs, and config parsing.
- Custom fuzz generators for XChain-specific types and edge cases.

## [0.2.5] - 2026-04-06

### Added
- Boundary test suite covering polling, connection pool, WHERE-clause construction, identifiers, connectors, global state, and error propagation at operational limits.

## [0.2.4] - 2026-04-06

### Added
- End-to-end test suite for the test harness itself: bootstrap, transaction pipeline, action flow orchestration, polling reliability, teardown, and result accuracy.

## [0.2.3] - 2026-04-06

### Added
- Smoke test suite for fast infrastructure health checks: bootstrap globals, service connector pings, database schema, crypto toolchain, mining control, and a minimal issue-and-send round trip.

## [0.2.2] - 2026-04-06

### Added
- Integration test suite for test-suite orchestration: bootstrap lifecycle, transaction pipeline, helper-to-DB assertion contracts, connection pool management, polling, and state management.
- Shared mock fixtures for service responses, database rows, and driver injection.

## [0.2.1] - 2026-04-06

### Added
- Unit test suite for internal logic: network config, database query builders and polling, action helpers, service connectors, crypto and transaction helpers, and bootstrap.

## [0.2.0] - 2026-04-06

### Added
- VM end-to-end tests: DEPLOY and EXECUTE with a counter contract and constructor params.
- Staking end-to-end tests: STAKE, UNSTAKE, DELEGATE, and duplicate-stake rejection.
- VM and staking test helpers.
- Additional database polling methods for the new action types.

## [0.1.0] - 2026-04-02

### Added
- COINPay end-to-end test infrastructure with a happy-path settlement test.
- Database polling methods for order matching and COINPay obligations.
- Custom-outputs support in the transaction helper for native coin payments.
