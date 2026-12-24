<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright © 2025-2026 Dankest, LLC -->

# XChain Platform End-to-End Test Suite

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.5-blue" alt="Version">
  <img src="https://img.shields.io/badge/tests-5%2C603%2B%20passing-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/node-%3E%3D22-green" alt="Node">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/coverage-actions%20%7C%20unit%20%7C%20integration%20%7C%20e2e%20%7C%20federation%20%7C%20sdk%20%7C%20smoke%20%7C%20boundary%20%7C%20fuzz%20%7C%20chaos%20%7C%20regression%20%7C%20security%20%7C%20codec%20%7C%20parity%20%7C%20mutation%20%7C%20performance-brightgreen" alt="Coverage">
</p>

End-to-end Mocha test suite for the XChain Platform. Exercises the full platform stack (encoder, decoder, indexer, explorer, hub, UTXO tracker, and regtest miner) against a live regtest deployment. Tests are not mocked; they broadcast real transactions to a regtest coin node and verify that the platform processes them correctly end to end.

## Features

- **33 ACTION test suites:** ADDRESS, AIRDROP, ATTEST, BATCH, BROADCAST, CALLBACK, COINPAY, COLLECT, DELEGATE, DEPLOY, DEPOSIT, DESTROY, DISPENSER, DIVIDEND, EXECUTE, FILE, ISSUE, LINK, LIST, MESSAGE, MINT, ORDER, PRICE, ROLLCALL, SEND, SLASH, SLEEP, STAKE, SWAP, SWEEP, UNSTAKE, WITHDRAW, XBRIDGE
- **Full transaction lifecycle:** BIP39/BIP32 wallet generation, regtest funding, PSBT construction, signing, broadcast, mining, indexer verification
- **7 service connectors:** BlockchainConnector, XChainUtxoTrackerConnector, XChainEncoderConnector, XChainIndexerConnector, XChainHubConnector, RegtestMinerConnector, and MariaDB Database class
- **Hub auto-discovery:** falls back to xchain-hub for service endpoint resolution when env vars are not set
- **Multi-chain support:** Bitcoin, Litecoin, and Dogecoin today on regtest
- **P2SH two-step encoding:** automatic detection and handling of two-transaction P2SH flows for messages exceeding 76 bytes
- **Database polling assertions:** 30+ `waitFor*` methods that poll the indexer MariaDB until ACTION records appear, with configurable timeouts and performance tracking
- **UTXO verification cache:** tracks confirmed UTXOs between transactions to avoid stale mempool entries
- **Wallet memory cleanup:** seed and private key buffers are zeroed during teardown
- **Performance instrumentation:** bootstrap phase timing, per-poll metrics, custom Mocha reporter writing JSON to `perf-results/`
- **Federation and attestation tests:** multi-hub PBFT round-trip suites (multiHubAttestation, llmAttestation, nodeProof) exercising quorum, consensus state buffering, and LLM/http_get attestation providers
- **SDK-driven tests:** action lifecycle tests via the bundled `xchain-sdk` local package, including chunked DEPLOY, x402, MCP, and ticker-ID equivalence
- **Security tests:** VM sandbox escape, policy enforcement, and input validation suites against the live regtest stack
- **Codec unit tests:** standalone encoder/decoder wire-format tests with no services required
- **Multi-chain parity tests:** cross-chain ledger-hash and state consistency checks across Bitcoin, Litecoin, and Dogecoin today
- **Mutation testing:** Stryker Mutator with two-phase config (Phase 1: unit only; Phase 2: unit + integration)
- **1777+ tests:** actions, unit, integration, e2e, federation, sdk, smoke, boundary, fuzz, chaos, regression, security, codec, parity, mutation, and performance

## Documentation

Full documentation is available in the [xchain-documentation](https://github.com/XChain-Platform/xchain-documentation/tree/master/components/e2e-test) repository:

| Document | Description |
|---|---|
| [README](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/e2e-test/README.md) | Overview, architecture, test lifecycle, service connectors |
| [Architecture](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/e2e-test/architecture.md) | Data flow, connector classes, bootstrap sequence, polling pattern |
| [Configuration](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/e2e-test/configuration.md) | Environment variables, hub discovery fallback, Docker setup |
| [Operations](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/e2e-test/operations.md) | Running tests, Docker execution, troubleshooting, CI integration |

## Quick Start

Clone the repository and install dependencies:

```bash
git clone https://github.com/XChain-Platform/xchain-e2e-test.git
cd xchain-e2e-test
npm install
```

Create a `.env` file (or let the suite discover config from xchain-hub):

```env
COIN=bitcoin
NETWORK=regtest
NODE_URL=localhost
NODE_PORT=18443
NODE_USER=rpc
NODE_PASSWORD=rpc
UTXO_TRACKER_URL=localhost
UTXO_TRACKER_API_PORT=3030
ENCODER_URL=localhost
ENCODER_API_PORT=3031
# Optional. Only needed when the encoder is deployed with API_KEY set; the
# harness then sends it as x-api-key, which the encoder requires on every
# JSON-RPC method including ping. Leave unset for an unkeyed encoder.
ENCODER_API_KEY=
INDEXER_URL=localhost
INDEXER_API_PORT=3032
INDEXER_DB_NAME=XChain_BTC_Regtest_Indexer
INDEXER_DB_USER=indexer_user
INDEXER_DB_PASS=indexer_pass
REGTEST_MINER_URL=localhost
REGTEST_MINER_API_PORT=3033
```

Run the full action test suite (requires all services running):

```bash
npm test
```

Run tests that don't require live services:

```bash
npm run test:unit
npm run test:regression:p0
```

## Running the SDK suites locally

`test/sdk/**` requires two packages that `package.json` declares as
`file:./xchain-sdk` and `file:./xchain-hub`: local, gitignored vendor
directories that a fresh checkout does not have. Without them, those suites
fail at `require()` time with `Cannot find module 'xchain-sdk'`.

The CI venue fills `./xchain-sdk` and `./xchain-hub` with real staged package
snapshots before it runs `npm ci`. Nothing in this repo does that
automatically on `npm test` (no `pretest` hook), because a pretest would
silently overwrite a CI-staged snapshot with a symlink the next time CI ran
this script by mistake. Staging is therefore a separate, opt-in step you run
by hand:

```bash
npm run stage:siblings:check   # report state, changes nothing
npm run stage:siblings         # symlink ../xchain-sdk and ../xchain-hub in, if empty
npm install                    # only if node_modules/xchain-sdk or xchain-hub were stale
```

`npm run stage:siblings` symlinks the sibling `xchain-sdk` and `xchain-hub`
checkouts (`../xchain-sdk`, `../xchain-hub`, next to this repo) into the
vendor slots when they are absent or empty. If a directory already holds a
staged snapshot (its own `package.json`), the script leaves it alone and
says so; it never overwrites real content. Remove a symlink it created with
`node bin/stage-siblings.js --unstage`.

## Scripts

| Command | Description |
|---|---|
| `npm test` | Full action test suite (27 ACTION types, `--timeout 0`, requires live stack, 315 tests) |
| `npm run test:unit` | Unit tests (3,653 tests, no services required) |
| `npm run test:integration` | Integration tests (487 tests: 117 stubbed I/O + 142 live) |
| `npm run test:e2e` | E2E meta-tests (38 tests, validates suite against live services) |
| `npm run test:smoke` | Smoke tests (18 tests, quick bootstrap and connectivity checks) |
| `npm run test:boundary` | Boundary tests (145 tests, edge cases and limits) |
| `npm run test:fuzz` | Fuzz tests (170 tests, property-based via fast-check) |
| `npm run test:fuzz:quick` | Quick fuzz (30s timeout, 170 tests) |
| `npm run test:chaos` | Chaos engineering tests (80 tests, failure injection) |
| `npm run test:chaos:quick` | P0 chaos only (23 tests) |
| `npm run test:regression` | Full regression suite (190 tests, P0+P1+P2) |
| `npm run test:regression:p0` | Regression P0: critical gate (150 tests, < 500ms) |
| `npm run test:regression:p0p1` | Regression P0+P1: merge gate (170 tests, < 500ms) |
| `npm run test:perf` | Performance tests with custom reporter (18 tests) |
| `npm run test:perf:actions` | Performance-instrumented action tests (315 tests) |
| `npm run test:perf:e2e` | Performance-instrumented E2E tests (38 tests) |
| `npm run test:mutate` | Mutation testing, Phase 1 (unit tests only; sibling checkouts are required) |
| `npm run test:mutate:integration` | Mutation testing, Phase 2 (unit + stubbed integration; sibling checkouts are required and Docker-backed live suites are excluded) |
| `npm run perf:gate` | CI performance gate check |
| `npm run perf:report` | Generate performance report |
| `npm run mutate:report` | Generate mutation testing report |
| `npm run stage:siblings` | Symlink the sibling `xchain-sdk`/`xchain-hub` checkouts into the gitignored vendor dirs, when empty (see "Running the SDK suites locally") |
| `npm run stage:siblings:check` | Report vendor-dir and `node_modules` link state, changes nothing |

## Test Suite

| Type | Tests | Description |
|---|---|---|
| Unit | ~553 | Connector methods, cryptoHelper, transactionHelper, action helpers, initialCheck logic, perfCollector |
| Integration | ~188 | Bootstrap flow, pipeline wiring, database polling, error propagation, wallet/UTXO cache (stubbed + live) |
| E2E | ~38 | Full lifecycle validation against live services (bootstrap, transaction pipeline, polling, teardown) |
| Smoke | ~18 | Bootstrap env vars, connector pings, database connectivity, crypto wallet, mining, gas token |
| Boundary | ~144 | WHERE clause construction, connector URL building, polling timeouts, connection pool exhaustion, global state |
| Fuzz | ~53 | Action message mutation, config parsing, connector inputs, crypto inputs, DB filters, type confusion |
| Chaos | ~80 | Bad PSBT, connector timeouts, DB disconnect, gas bootstrap failure, teardown failure, UTXO/wallet races |
| Regression | ~147 | Tagged cross-suite subset: P0 (101), P1 (23), P2 (20) |
| Security | ~13 | VM sandbox escape, policy enforcement, input validation against the live regtest stack |
| Federation | ~16 | Multi-hub PBFT round-trip: quorum, consensus state buffering, LLM/http_get attestation providers |
| SDK | ~279 | Action lifecycle via the bundled `xchain-sdk` package: chunked DEPLOY, x402, MCP, ticker-ID equivalence |
| Codec | ~19 | Standalone encoder/decoder wire-format tests, no services required |
| Parity | ~3 | Cross-chain ledger-hash and state consistency across Bitcoin, Litecoin, and Dogecoin today |
| Mutation | 2 phases | Stryker Mutator: Phase 1 (unit), Phase 2 (unit + integration) |
| Performance | 3 modes | Custom Mocha reporter, bootstrap timing, poll instrumentation |
| Actions | ~226 | Full action tests against live regtest (ISSUE, SEND, MINT, etc.) |
| **Total** | **~1777+** | |

### Row-root rolling upgrade

`test/attestMirror/row_root_roll/row_root_rolling_upgrade.test.js` runs five hubs on hub release v1.0.10
with a 64 KiB peer payload limit, archives 500 price rows as a row-root anchor on DOGE
regtest, and shows that the announcement is too large for the peers. It then upgrades the
hubs one at a time, author first, and shows that the stuck archive settles everywhere.

Run it on a host that runs the attest-mirror stacks, through the platform's attest-mirror
rail script with the leg named:

```bash
ROOT_ROLL_NEW_REF=<hub commit, tag or branch> \
  <attest-mirror rail script> --id <run id> \
  test/attestMirror/row_root_roll/row_root_rolling_upgrade.test.js
```

The leg is opt-in, like `test/attestMirror/view_change/`: `npm run test:attest-mirror` never
walks its directory, so it runs only when named, either as above or with
`npm run test:attest-mirror:row-root-roll`. Keep it out of the default list until the hub
release that fixes oversize row-root announcements ships.

| Variable | Default | Meaning |
|---|---|---|
| `ROOT_ROLL_OLD_REF` | `v1.0.10` | Hub source the fleet starts on. |
| `ROOT_ROLL_NEW_REF` | the stack's own hub checkout | Hub source each hub upgrades to. |
| `ATTEST_MIRROR_HUB_GIT_SOURCE` | the stack's own hub checkout | Repository the refs are read from. Set it when a ref is not pushed yet. |
| `ROOT_ROLL_FLUSH_OLD_QUORUM` | unset | `1` also triggers the old publishers while they still form a quorum alone. That case can fail: the old release may anchor the stuck sequence again. |

**Expected runtime:** not measured yet. Each case may take up to 4 hours before Mocha ends
it, which is a ceiling and not an estimate. Replace this line with the time of the first
passing run.

| Case | What it proves |
|---|---|
| Frame precondition | Built by each release's own code, the 500-row announcement exceeds 64 KiB on the old release only, and the old sign request still fits. A run without this gap could not show the failure. |
| Boot | The five hubs finalize checkpoints on the old release and hold a signing quorum by themselves. |
| First anchor | The anchor is valid in row-root form on DOGE. Every follower closes the author's socket with code 1009, and followers log `Max payload size exceeded`. |
| Stranded followers | After DOGE finality and three announce retries, every follower still holds the batch as `signed` and has no anchor transaction on the bundle's checkpoints. |
| Each of five upgrades | The upgraded hub holds the stuck batch as `anchored`, checkpoints finalize on all five hubs, no upgraded hub sent an oversize frame, and no batch sequence has two anchors. |
| After the roll | All five hubs hold the same batch, stamped the price rows alike, and compute the same next sequence. |
| New batch | A second 500-row batch reaches quorum, anchors in row-root form and settles on every hub, including one restarted between signing and settling. |

## Dependencies

### Runtime

| Package | Purpose |
|---|---|
| `axios` | HTTP client for all service connector JSON-RPC calls |
| `bitcoinjs-lib` | Bitcoin primitives: PSBT construction, transaction signing, address generation |
| `bip32` | BIP32 HD wallet key derivation |
| `bip39` | BIP39 mnemonic seed generation |
| `ecpair` | ECDSA key pair creation for PSBT signing |
| `tiny-secp256k1` | Elliptic curve math backend for BIP32 and ECPair |
| `mariadb` | MariaDB client for indexer database polling |
| `mocha` | Test framework (`--timeout 0` for on-chain confirmation polling) |
| `dotenv` | Environment variable loading from `.env` files |

### Development

| Package | Purpose |
|---|---|
| `sinon` | Mocking, stubbing, and spying for unit and integration tests |
| `fast-check` | Property-based (fuzz) testing with automatic shrinking |
| `@stryker-mutator/core` | Mutation testing framework |
| `@stryker-mutator/mocha-runner` | Mocha integration for Stryker |

## Related

- [Regtest Development Guide](https://github.com/XChain-Platform/xchain-documentation/blob/master/developer-guide/regtest-development.md): setting up a local regtest environment
- [Regtest Miner](https://github.com/XChain-Platform/xchain-regtest-miner): auto-mining service the E2E suite depends on
- [Encoder](https://github.com/XChain-Platform/xchain-encoder): constructs XChain transactions tested by this suite
- [Indexer](https://github.com/XChain-Platform/xchain-indexer): processes transactions and maintains token state verified by this suite
- [Testing Guide](https://github.com/XChain-Platform/xchain-documentation/blob/master/developer-guide/testing.md): platform-wide testing philosophy and coverage

---

**Copyright &copy; 2025-2026 Dankest, LLC**

**Based on XChain Platform by Dankest, LLC &ndash; https://dankest.llc**

Licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0-or-later)
with a commercial license available for proprietary use.

You may use, modify, and distribute this material under the terms of the License.
See [LICENSE](./LICENSE.md) and [NOTICE](./NOTICE.md) for full terms.
See the [licensing overview](https://docs.xchain.io/legal/licensing).
