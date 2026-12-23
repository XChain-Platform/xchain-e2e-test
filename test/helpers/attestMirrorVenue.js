'use strict';

/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 * THE ATTEST-RESPONSE MIRROR VENUE: five hubs that actually SERVE `/hub-db/*`,
 * and two independent indexers that consume it through the mirror.
 *
 * WHY A NEW VENUE. An ATTEST response no longer rides an on-chain transaction:
 * it is finalized over P2P, written to the hub's `attestation_responses` table,
 * gossiped to the whole federation, and carried to every indexer by the hub
 * mirror. Nothing in this repo could exercise that shape. `MultiValidatorHub`
 * runs its hubs IN PROCESS with P2P only and starts no hub API at all, so it has
 * no `/hub-db/snapshot/*` route, no WebSocket broadcaster and therefore no
 * mirror; `oracleBatchVenue` seeds `capability_snapshots` by hand and likewise
 * starts no hub API. The one precedent that spawns REAL `xchain-hub/src/api.js`
 * and `xchain-indexer/src/api.js` children wired to each other over the mirror is
 * `oracleBatchReplay.js`, and this file is that precedent widened from one node
 * to a federation.
 *
 * WHAT IT STANDS UP:
 *   - N hubs (default 5), each a real `api.js` child with its own database, its
 *     own Ed25519 identity, its own P2P port and its own HTTP port, mutually
 *     seeded so `ATTEST_RESULT` gossip flows across the whole federation. Every
 *     hub serves `/hub-db/snapshot/attestation_responses` and the WS broadcaster,
 *     which is the half `MultiValidatorHub` cannot provide.
 *   - M indexers (default 2), each a real `api.js` child on BTC regtest with its
 *     own indexer database and its own MIRROR database, FOLLOWING A DIFFERENT
 *     HUB. Two indexers on two different hubs is the whole point: the dissemination
 *     test asks whether an indexer whose hub was never in the responsible set
 *     reaches the identical state, and one indexer cannot ask that.
 *   - The regtest-only timing seams turned all the way down, so a response binds
 *     in seconds rather than in the frozen 120 + 120: the hubs get
 *     `ATTEST_RESPONSE_FORWARD_S_OVERRIDE`, and the indexers get
 *     `HUB_SYNC_ATTEST_RESPONSE_GRACE_S` / `HUB_SYNC_PRICE_GRACE_S` /
 *     `HUB_SYNC_ORACLE_GRACE_S` at 0. Both seams are refused off regtest by the
 *     product itself, so neither can travel.
 *
 * THE DISCOVERY POLL AND THE ROUND TIMEOUT ARE LIVE OPTIONS, and this note used
 * to say the opposite. It claimed `ATTESTATION_POLL_MS` and
 * `ATTESTATION_ROUND_TIMEOUT_MS` could not reach a spawned `api.js` hub because
 * that file left them out of the `p2pConfig` it assembles. Re-measured
 * 2026-09-07 (zero-confirmation-flip spec D83): `xchain-hub/src/api.js:403`
 * reads both into `p2pConfig`, so `attestationPollMs` and
 * `attestationRoundTimeoutMs` on this venue DO change what a hub does, which is
 * what `buildHubEnv` has been exporting all along and what ZC1 sets to 3000 to
 * measure the fleet default (spec §3.3, D8).
 *
 * What is still true, and is the reason the note existed: a request waits up to
 * ONE poll interval before its round starts, whatever the forward margin is, so
 * a drill budgets for the interval it set rather than for zero.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *   - It does not stake. A responsible set is resolved from BTC stake, and the
 *     staking pipeline (fund, gas, `sendStakeV1`, mine past the burial) belongs
 *     to the driving suite, which already owns `stakeHelper` and the funded
 *     wallets. Pass the identities you staked in as `opts.identities` and the
 *     hubs will sign with exactly those keys.
 *   - It does not make requests. `attestationHelper` and `vmHelper` do that.
 *   - It borrows, read-only, the standing stack's BTC regtest decoder database
 *     (the chain in parsed form) and its BTC indexer API (the chain's own
 *     capability oracle and the request feed the hubs poll). Every coordinate for
 *     both comes from the standing hub's config oracle, exactly as
 *     `oracleBatchReplay` resolves them, so nothing here is hardcoded and no
 *     credential is written to a file or a command line.
 *
 * SERIAL. Five hub processes plus two indexer processes plus their databases is
 * the heaviest venue in the suite, and it shares the one disposable MariaDB
 * container with the oracle drills. Run one at a time.
 ********************************************************************/

const fs   = require('fs');
const crypto = require('crypto');
const net  = require('net');
const os   = require('os');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const mariadb = require('mariadb');
const axios   = require('axios');

const { startDisposableHubDb } = require('./disposableHubDb');
const { waitFor }              = require('./consensusWait');
const { loadHubModule, ValidatorIdentity, pickFreePorts } = require('./multiValidatorHubHelper');
const xchainPrice = require('./xchainPriceConstants');
const { computeResponsibleSigners }  = require('./attestationHelper');
const {
    hubDbSyncEnv,
    indexerHubDbPlan,
    resolveChainOnlyIndexers
} = require('./attest_mirror_venue/chain_only');
const { GATE_BOOT_CODES, planGateRowRewrite } = require('./attest_mirror_venue/gate_boot_record');
// The credential layer, shared with the AT2 replay rig rather than copied: both
// resolve the same stores in the same order, and two copies of that order drift.
const {
    readHubConfigTree,
    resolveServiceCredential,
    HUB_CONFIG_REDACTION
} = require('./oracleBatchReplay');
const XChainHubConnector     = require('../../src/XChainHubConnector.js');
const XChainIndexerConnector = require('../../src/XChainIndexerConnector.js');

// Five hubs at redundancy 3 is the shape the mirror design names: with a
// three-slot responsible set on a five-hub federation, two hubs never run the
// round and can only learn the result from gossip, which is the property the
// dissemination leg exists to prove.
const DEFAULT_HUB_COUNT     = 5;
const DEFAULT_INDEXER_COUNT = 2;

// Redundancy is a REQUEST parameter, not a hub knob: the contract passes it to
// `xchain.attestation.request({ redundancy: 3 })`. Exported so a suite and this
// header cannot drift about what the venue is sized for.
const VENUE_REDUNDANCY = 3;

// The regtest-only forward margin. The frozen constant is 120s, and on regtest,
// where blocks are stamped at about wall clock now, that means no response can
// bind for two real minutes per attestation. Five is long enough to survive
// gossip plus stream lag on a loaded venue and short enough that a drill closes
// in seconds.
// Tables the chain-database seed does NOT copy: hub-authored state the venue
// reads from its own mirror database instead, rebuilt per run from this run's
// hubs. price_snapshots alone is ~87 MB on this venue and would be inert in the
// chain database anyway, because the indexer reads mirrored tables from
// HUB_DB_NAME.
const CHAIN_CLONE_SKIP_TABLES = new Set(['price_snapshots']);

// A chain database is reused only when a seed or venue copy finished writing it.
// The reuse check reads blocks, actions and one ledger hash, and a seed cut off
// after those tables passed it with other tables short: measured 2026-09-29,
// a venue database interrupted mid-seed held 59 of the standing node's
// 71 unstakes, and every indexer built from it halted at the next block with
// "escrowJournal: locked total ... nets negative". The marker is dropped before
// the first table is copied and written after the last one.
const CHAIN_SEED_MARKER = 'venue_seed_complete';

// Rows per page when seeding. Big enough that the 283k-row state tree copies in
// tens of pages, small enough that no single batch holds the table in memory.
const CHAIN_CLONE_PAGE = 10000;

// Record that every table of a venue chain database was written, and from where.
async function writeSeedMarker(conn, source) {
    await conn.query('CREATE TABLE `' + CHAIN_SEED_MARKER + '` ' +
        '(source VARCHAR(128) NOT NULL, completed_at DATETIME NOT NULL)');
    await conn.query('INSERT INTO `' + CHAIN_SEED_MARKER + '` (source, completed_at) VALUES (?, UTC_TIMESTAMP())',
        [String(source)]);
}

const DEFAULT_FORWARD_S = 5;

// The batch window, same seam. Small so a window can be closed inside a drill.
const DEFAULT_BATCH_WINDOW_S = 30;

// The gossip hop this venue budgets for, and the figure both timing invariants are
// judged against. It is a BUDGET, not a measurement: five hubs on loopback hop in
// milliseconds, and the number is the ceiling the venue is willing to call ordinary
// once process scheduling on a loaded host is included. AT2 deliberately drives the
// delay proxy far above it, which is the point of that test and not a violation of
// this: the invariant governs the venue's own resting knobs.
const GOSSIP_HOP_BUDGET_S = 2;

// How many times `statusOf` re-reads `/status` when the read fails WITHOUT an HTTP
// status, and how long it waits between those reads. Three attempts over two seconds
// covers a socket dropped under load without hiding a listener that is genuinely gone:
// an indexer that is down stays down and still fails the leg, about two seconds in,
// while a single dropped connection costs one retry rather than the whole leg.
const STATUS_TRANSPORT_ATTEMPTS = 3;
const STATUS_TRANSPORT_RETRY_MS = 1000;

// The two window keyings this venue knows how to reason about, named so a verdict cannot
// be spelled two ways in the helper and its guard. `effective_time` is the signed field
// every hub reads identically; `finalized_at` is the per-hub wall clock older hubs keyed
// on, kept because XCHAIN_HUB_PATH can point at one.
const WINDOW_KEY_SIGNED     = 'effective_time';
const WINDOW_KEY_WALL_CLOCK = 'finalized_at';

// Every mirror barrier the indexer has a grace for, read from the indexer itself so
// this venue cannot fall behind a barrier being added. The names are the keys; the
// frozen values are irrelevant here because the venue sets all of them to zero.
// Resolved from BRIDGE_RAIL_REPO_ROOT when a drive has pinned one, because this venue spawns
// the indexer out of that root and reading the barrier names from the SHARED checkout instead
// would describe a different build than the one running. Unset keeps the relative path exactly.
const { HUB_SYNC_WATERMARK_GRACE_S } = require(
    process.env.BRIDGE_RAIL_REPO_ROOT
        ? require('path').join(process.env.BRIDGE_RAIL_REPO_ROOT, 'xchain-indexer', 'src', 'hub', 'hub_db_sync.js')
        : '../../../xchain-indexer/src/hub/hub_db_sync.js');
const MIRROR_BARRIERS = Object.freeze(Object.keys(HUB_SYNC_WATERMARK_GRACE_S));

// THE GRACE TABLE IS NOT THE FAMILY, and the difference is two whole members.
//
// `MIRROR_BARRIERS` above is the eight keys of the indexer's grace table (price,
// oracle, match, call, anchorAttest, attestResponse, bridge, policy). The indexer
// reports TEN watermark-keyed barrier reasons: `list_share_sync_barrier` and
// `snapshot_sync_barrier` are pure content and have no grace, so they have no keys,
// so the venue's zero-grace pinning never reaches them and a list derived from the
// grace table cannot see them at all. A leg enumerating the family has to name them
// explicitly, and inventing graces for them to make the derived list line up would
// change the indexer's behaviour to suit the harness.
//
// So the family is derived from the indexer's OWN source instead of the grace
// table, and the gap between the two is exported rather than papered over. The
// two `_barrier` reasons deliberately NOT in the family are `bridge_proof_barrier`
// and `call_presence_barrier`: neither is keyed on the mirror stream watermark.
// Anchored on the file this directory is actually read for, XChainIndexer.js,
// rather than on the mirror module: the mirror moved into src/hub/ and taking its
// dirname would point the barrier scan one directory below the tree it wants.
const INDEXER_SRC_DIR = path.dirname(require.resolve('../../../xchain-indexer/src/XChainIndexer.js'));
const MIRROR_BARRIER_REASON_RE = /'([a-z0-9_]+_sync_barrier|anchor_attest_barrier)'/g;
let internalMirrorBarrierReasons = null;

/**
 * Every watermark-keyed barrier reason string the indexer can report, read from
 * `XChainIndexer.js` so a barrier added there cannot be missing here.
 *
 * A SET, not a sequence: the evaluation order is the block loop's and only
 * `/status` can be asked for it, so a leg asserting loop order must read it from
 * the running node rather than from this list.
 *
 * Lazy and cached: the source file is large and only the legs that enumerate the
 * family pay for reading it.
 */
function mirrorBarrierReasons() {
    if (internalMirrorBarrierReasons) return internalMirrorBarrierReasons;
    // The entry plus its parts directory: the structure pass split the block loop's
    // barriers out of XChainIndexer.js into XChainIndexer/*.js (price_barriers,
    // mirror_barriers, stall_health), so a scan of the entry alone finds nothing and
    // reads as "wrong tree" against the right one.
    const files = [path.join(INDEXER_SRC_DIR, 'XChainIndexer.js')];
    const parts = path.join(INDEXER_SRC_DIR, 'XChainIndexer');
    if (fs.existsSync(parts)) {
        for (const f of fs.readdirSync(parts).sort()) if (f.endsWith('.js')) files.push(path.join(parts, f));
    }
    const seen = new Set();
    for (const file of files) {
        for (const m of fs.readFileSync(file, 'utf8').matchAll(MIRROR_BARRIER_REASON_RE)) seen.add(m[1]);
    }
    if (seen.size === 0) {
        throw new Error('attestMirrorVenue: no mirror barrier reason strings found in ' +
            files.join(', ') + '; the venue is reading the wrong tree');
    }
    internalMirrorBarrierReasons = Object.freeze(Array.from(seen).sort());
    return internalMirrorBarrierReasons;
}

/**
 * The reason string one grace key names, derived rather than tabulated.
 *
 * Most keys are `<snake>_sync_barrier`; `anchorAttest` is `anchor_attest_barrier`
 * with no `_sync`. Both spellings are tried against the strings actually present
 * in the indexer, and a key matching neither THROWS: a grace key whose reason the
 * venue cannot name is a renamed barrier, and guessing would silently drop a
 * member out of every enumeration built on this.
 */
function gracedBarrierReason(barrier) {
    const snake  = String(barrier).replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
    const reasons = new Set(mirrorBarrierReasons());
    for (const candidate of [snake + '_sync_barrier', snake + '_barrier']) {
        if (reasons.has(candidate)) return candidate;
    }
    throw new Error('attestMirrorVenue: grace key ' + JSON.stringify(barrier) +
        ' names no barrier reason in XChainIndexer.js (tried ' + snake + '_sync_barrier and ' +
        snake + '_barrier); the barrier was renamed and this venue is now blind to it');
}

/**
 * The members the venue's grace pinning CANNOT reach, because they have no grace
 * key. Today those are `list_share_sync_barrier` and `snapshot_sync_barrier`, and
 * the set is computed rather than asserted so another ungraced member shows up here
 * the day it is added.
 */
function ungracedMirrorBarrierReasons() {
    const graced = new Set(MIRROR_BARRIERS.map(gracedBarrierReason));
    return mirrorBarrierReasons().filter((r) => !graced.has(r));
}

// `attestResponse` -> `HUB_SYNC_ATTEST_RESPONSE_GRACE_S`, the spelling
// `resolveWatermarkGrace` reads for that barrier.
function graceEnvKey(barrier) {
    return 'HUB_SYNC_' + String(barrier).replace(/[A-Z]/g, (c) => '_' + c).toUpperCase() + '_GRACE_S';
}

// The env pairs for every barrier, each defaulting to zero and each overridable by name.
function graceEnv(graces) {
    const out = {};
    for (const barrier of MIRROR_BARRIERS) {
        const v = (graces || {})[barrier];
        out[graceEnvKey(barrier)] = String(v === undefined || v === null ? DEFAULT_GRACE_S : v);
    }
    return out;
}

// Round cadence for the venue's hubs. LOWER than the hub's own defaults (15000 and
// 120000) on purpose, and only ever lower: see the note at the ATTESTATION_* keys in
// buildHubEnv for why raising the round timeout is the unsafe direction.
const DEFAULT_ATTESTATION_POLL_MS          = 2000;
const DEFAULT_ATTESTATION_ROUND_TIMEOUT_MS = 30000;

// DB_QUERY_TIMEOUT for the spawned hubs, in milliseconds. The hub defaults to 30 s, which
// cuts schema bootstrap DDL on a busy rail; the venue gives its hubs 300 s.
const DEFAULT_HUB_DB_QUERY_TIMEOUT_MS = 300000;

// Mirror barrier graces, at zero: the barrier then holds only for content the
// stream has not yet delivered, which is the thing under test, rather than for a
// fixed wait. Set to 0 rather than left unset because the frozen 120 would make
// every block wait out the grace on a chain stamped at now.
const DEFAULT_GRACE_S = 0;

// How long a child has to boot far enough to answer. The indexer's
// verifyTables/runMigrations against an empty database is where most of it goes.
// Sized for a venue whose database shares a spinning disk with CI gates: there a
// hub's table bootstrap took 163 s and then over 180 s, against 18 s on an idle
// disk. A child that exits ends the wait at once (waitForChildBoot), so the long
// bound costs time only while the child is alive and still booting.
const BOOT_WAIT_MS = 600_000;

/**
 * Poll a spawned child's readiness probe until it answers, the child exits, or
 * the deadline passes. An exit ends the wait immediately instead of polling a
 * dead process out to the deadline.
 *
 * @param proc   the ChildProcess (its exitCode is read on every poll)
 * @param probe  () => {ok:boolean, ...} | Promise of same
 * @param opts   {timeoutMs, intervalMs, now} passed to waitFor
 * @returns {ok, waitedMs, last, dead}
 */
async function waitForChildBoot(proc, probe, opts) {
    const res = await waitFor(async () => {
        if (proc.exitCode !== null) return { ok: true, dead: true };
        return probe();
    }, Object.assign({ timeoutMs: BOOT_WAIT_MS }, opts));
    const dead = Boolean(res.last && res.last.dead);
    return { ok: res.ok && !dead, waitedMs: res.waitedMs, last: res.last, dead: dead };
}

// The indexer JSON-RPC ports as the stack PUBLISHES them, which are not the ports the
// hub's config oracle stores (those are container-internal, 3004 on every chain). Same
// convention `oracleBatchReplay` carries.
//
// Per-coin rather than BTC-only because the config oracle's value is wrong for a
// host-run process on EVERY chain, not just bitcoin: falling back to it dials a port
// nothing listens on and the caller sees a connection refused it can only swallow.
const PUBLISHED_INDEXER_API_PORT = { BTC: 3024, DOGE: 3124, LTC: 3224 };
const DEFAULT_BTC_INDEXER_API_PORT = PUBLISHED_INDEXER_API_PORT.BTC;

// Child output kept for a failure message. A hub that dies during boot says why
// on its own stderr and nowhere else.
//
// RAISED FROM 200 after it ate the evidence it exists to preserve. The venue
// borrows the standing chain, so any attestation request an earlier failed run
// left pending is retried by these hubs every poll for the rest of its deadline,
// several log lines each time. On 2026-09-04 two such stale requests pushed the
// whole of a live round out of the buffer, and the drill's failure message
// showed only their retries: the round under test appeared never to have
// happened, which sent the investigation looking for a request feed that was
// working fine.
const LOG_TAIL_LINES = 1200;

// Guards every identifier interpolated into SQL. Database names cannot be
// parameterized, so the only safe posture is to refuse anything that is not a
// plain identifier rather than to escape it.
const SAFE_IDENT = /^[A-Za-z0-9_]+$/;

/**
 * The decoder database credential, from the first store that actually holds one.
 *
 * A THIN WRAPPER ON PURPOSE. The stores, their order and the redaction sentinel are
 * defined once in `oracleBatchReplay.js` (`resolveServiceCredential`) and shared,
 * because this venue and that rig resolve the SAME credential from the SAME stores
 * and a second copy of the order is a second thing to drift. Kept as its own function
 * because its call sites, and its unit tests, name the decoder specifically.
 *
 * Order, and why: an explicit `DECODER_DB_PASS` in the environment wins (an operator
 * overriding on purpose); then the hub's config oracle, which serves the LIVE value
 * once the call is authorized for its credential tier; then the per-coin sidecar,
 * which holds whatever the decoder used before its last recreate. The redaction
 * sentinel is refused by name at every step.
 *
 * Returns `{user, pass, source}`, or `{problem}` naming the store to fix. It never logs
 * a value and never puts one on a command line.
 */
function resolveDecoderCredential(dec, coin, network, allowEnv = true) {
    // `allowEnv` false means IGNORE the environment's DECODER_DB_*, which describe
    // ONE coin: the harness .env is Bitcoin's, and a venue for another coin that
    // takes them authenticates as `xchain_decoder_bitcoin_regtest` and then fails
    // ER_TABLEACCESS_DENIED on that coin's decoder database (2026-09-05, AT5).
    // An option rather than a coin comparison, because the rail switch swaps COIN
    // while leaving the credentials alone, so COIN cannot be trusted here.
    return resolveServiceCredential({
        oracle: dec || {}, coin: coin, network: network, allowEnv: allowEnv,
        passKey: 'DECODER_DB_PASS', userKey: 'DECODER_DB_USER',
        what: 'decoder database credential'
    });
}

// Prefix for every database this venue creates, and it is NOT cosmetic.
//
// The platform hub account holds no global CREATE: its grant is
// `XChain\_%\_MVH\_%`, deliberately narrow so a test fixture can make and drop its own
// databases and touch nothing else. A name outside that pattern is refused with
// ER_DBACCESS_DENIED at the first CREATE DATABASE, which is why the segment is pinned
// here in one place rather than spelled at each of the three call sites: hub, indexer
// and mirror databases must all match, and a name that drifts out of the pattern fails
// only on a live venue, never in a pure test.
const DB_PREFIX = 'XChain_AM_MVH_';

// MariaDB caps a database name at 64 characters and refuses a longer one only at
// CREATE DATABASE, deep inside a live drill (LS-ACC AT6 lost both replay cases to it).
// Refuse it at composition instead, naming the label to shorten.
const MAX_DB_NAME = 64;

function dbName(name) {
    if (name.length > MAX_DB_NAME) {
        throw new Error('attestMirrorVenue: database name ' + name + ' is ' + name.length +
            ' characters, over MariaDB\'s ' + MAX_DB_NAME + '; shorten the venue label');
    }
    return name;
}

function ident(name, what) {
    if (!SAFE_IDENT.test(String(name || ''))) {
        throw new Error('attestMirrorVenue: refusing to interpolate an unsafe ' + what + ': ' + name);
    }
    return String(name);
}

// MariaDB hands back BIGINT as BigInt and DECIMAL as string; both an assertion
// message and console output want plain JSON, and a BigInt in either throws.
function plain(rows) {
    return JSON.parse(JSON.stringify(rows, (k, v) => (typeof v === 'bigint' ? Number(v) : v)));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------------------
// Composition: the pure half
//
// Everything below this line is a function of its arguments alone. That is not
// tidiness: a venue this expensive cannot be booted to check whether it wired
// the right database into the right variable, so the wiring is pinned by a unit
// test (test/unit/helpers/attestMirrorVenue.test.js) and only the processes are
// left to the live drill.
// ---------------------------------------------------------------------------

/**
 * Which hub each indexer follows.
 *
 * Spread to the ENDS of the hub list rather than packed at the front, so with
 * two indexers on five hubs they follow hub 0 and hub 4. The dissemination test
 * needs one indexer whose hub is outside the request's responsible set, and the
 * responsible set is a hash ranking over pubkeys: nothing makes hub 0 and hub 1
 * likelier to differ than any other pair, but keeping the followed hubs as far
 * apart as the list allows also keeps them from sharing anything else the venue
 * might later assign by adjacency.
 *
 * Throws rather than returning duplicates: two indexers following ONE hub is a
 * venue that silently cannot ask the question it exists for.
 */
function assignFollowedHubs(hubCount, indexerCount) {
    if (!(hubCount >= 1) || !(indexerCount >= 1)) {
        throw new Error('attestMirrorVenue: hubCount and indexerCount must both be >= 1');
    }
    if (indexerCount > hubCount) {
        throw new Error('attestMirrorVenue: ' + indexerCount + ' indexers cannot each follow a distinct hub ' +
            'when there are only ' + hubCount + ' hubs');
    }
    const out = [];
    for (let i = 0; i < indexerCount; i++) {
        out.push(indexerCount === 1 ? 0 : Math.round((i * (hubCount - 1)) / (indexerCount - 1)));
    }
    if (new Set(out).size !== out.length) {
        throw new Error('attestMirrorVenue: followed-hub assignment collided: ' + out.join(','));
    }
    return out;
}

/**
 * How many ports the venue needs, and what each one is for.
 *
 * Three per hub (HTTP API, P2P listener, and the delay proxy that fronts the
 * P2P listener) plus one per indexer. Named here so the allocation and the
 * partition below cannot disagree about the count.
 */
function portCount(hubCount, indexerCount) {
    return (hubCount * 3) + indexerCount;
}

/**
 * Partition one already-allocated, already-free port list into the venue's four
 * roles.
 *
 * ONE allocation call and a pure partition, rather than four calls from four
 * bases. Separate probes from separate bases can hand back the same port when
 * the bases are close together or the probe races itself, and a hub whose API
 * port equals another hub's P2P port fails at listen time with an EADDRINUSE
 * that reads as a flaky venue rather than as an allocation bug. Partitioning a
 * single distinct list makes the collision unrepresentable.
 */
function planPorts(ports, hubCount, indexerCount) {
    const need = portCount(hubCount, indexerCount);
    if (!Array.isArray(ports) || ports.length < need) {
        throw new Error('attestMirrorVenue: need ' + need + ' ports for ' + hubCount + ' hubs and ' +
            indexerCount + ' indexers, got ' + (Array.isArray(ports) ? ports.length : typeof ports));
    }
    const used = ports.slice(0, need);
    if (new Set(used).size !== used.length) {
        throw new Error('attestMirrorVenue: port allocation handed back duplicates: ' + used.join(','));
    }
    return {
        hubApi:   used.slice(0, hubCount),
        p2p:      used.slice(hubCount, hubCount * 2),
        p2pProxy: used.slice(hubCount * 2, hubCount * 3),
        indexerApi: used.slice(hubCount * 3, hubCount * 3 + indexerCount)
    };
}

/** Where the venue probes from when nothing names a base. */
const DEFAULT_VENUE_BASE_PORT = 41000;

/** The per-slot probe base the stack runner exports for the leg it launches. */
const VENUE_BASE_PORT_ENV = 'AB_VENUE_BASE_PORT';

/**
 * The runner's own slot number, which is how a leg knows it is one of several running
 * side by side. `run-attest-mirror.js` puts it in the driver's environment and nothing
 * down the chain scrubs it, so it arrives in the mocha process alongside the base.
 */
const RUNNER_SLOT_ENV = 'ATTEST_MIRROR_SLOT';

/**
 * The port probe base for ONE venue, which is `planPorts`' guarantee carried one
 * level out, from inside a venue to between concurrent venues.
 *
 * `planPorts` makes two roles of one venue unable to share a port by partitioning a
 * single probe. Nothing made two VENUES unable to share one, and they run side by
 * side: `pickFreePorts` probes and returns, and no child binds until seconds later,
 * so two processes probing the same base are handed the same ports and the second
 * child to listen dies. Measured on a three-way concurrent run, where two legs lost
 * their whole `before all` hook to `listen EADDRINUSE 127.0.0.1:61017` and `:61030`
 * and reported 0 passing, which reads as two broken legs rather than as one
 * allocation that was never slot-aware.
 *
 * The runner already derives a disjoint window per concurrency slot and exports it.
 * Reading it HERE is what covers every leg: a leg that constructs the venue directly
 * and names no base is the common case, and a fix at the call sites would cover only
 * the legs that exist today. An explicit `basePort` still wins, so a caller that
 * places its own venues by hand (the bridge rail's two) is unchanged.
 *
 * A base that is set but unusable throws rather than falling back, because the
 * fallback is the shared window this exists to leave.
 *
 * @param {number} [explicit]  `opts.basePort`, the caller's own choice
 * @param {object} [env]       environment to read, normally `process.env`
 * @returns {number}           the base to probe upward from
 */
function resolveVenueBasePort(explicit, env) {
    if (explicit) return explicit;
    const source = env || {};
    const raw = source[VENUE_BASE_PORT_ENV];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        // UNDER THE RUNNER, AN ABSENT BASE IS A FAILURE AND NOT A DEFAULT. A leg that is
        // one of several concurrent slots and has no base of its own would fall back to
        // the shared window, every slot would probe the same ports, and the whole run
        // would come back as intermittently flaky barrier legs rather than as a missing
        // export. That is the failure this refuses to report quietly: the slot is the
        // evidence that a base was owed, so its presence without one throws.
        //
        // SLOT 0 IS A REAL SLOT. The check is presence, never truthiness, because the
        // first slot arrives as the string "0" and a truthiness test would wave through
        // exactly the case that collides with everything else.
        const slot = source[RUNNER_SLOT_ENV];
        if (slot !== undefined && slot !== null && String(slot).trim() !== '') {
            throw new Error('attestMirrorVenue: ' + RUNNER_SLOT_ENV + '=' + slot + ' names a concurrency ' +
                'slot but ' + VENUE_BASE_PORT_ENV + ' is unset, so this leg has no window of its own. ' +
                'Falling back to ' + DEFAULT_VENUE_BASE_PORT + ' would put every concurrent slot back ' +
                'in one shared window and surface as flaky legs rather than as the missing export. ' +
                'The stack driver derives the base per slot and run-leg.sh exports it.');
        }
        return DEFAULT_VENUE_BASE_PORT;
    }
    const base = Number(raw);
    if (!Number.isInteger(base) || base < 1024 || base > 65000) {
        throw new Error('attestMirrorVenue: ' + VENUE_BASE_PORT_ENV + '=' + raw + ' is not a usable probe base. ' +
            'The stack runner exports the slot\'s base as an integer between 1024 and 65000; ' +
            'falling back to ' + DEFAULT_VENUE_BASE_PORT + ' would put this leg back in the shared window.');
    }
    return base;
}

/**
 * The base a bridge rail drive probes from: the runner's per-stack `AB_VENUE_BASE_PORT`
 * when it is set, else the drive's own fixed base. A fixed base per drive collides when
 * two stacks run side by side, so the environment wins; a set but unusable value throws
 * through `resolveVenueBasePort` rather than falling back to the shared window.
 *
 * @param {number} driveDefault  the drive's own base (45000 token, 47000 policy)
 * @param {object} [env]         environment to read, normally `process.env`
 * @returns {number}
 */
function resolveRailVenueBasePort(driveDefault, env) {
    const source = env || {};
    const raw = source[VENUE_BASE_PORT_ENV];
    if (raw === undefined || raw === null || String(raw).trim() === '') return driveDefault;
    return resolveVenueBasePort(undefined, source);
}

/**
 * Venue bring-up requires an indexer `/status` answer to carry `indexerBlock`. Presence
 * is the test, never truthiness, because block 0 is a real answer. A 503 from a stalled
 * indexer still passes when it reports the counter.
 *
 * @param {*} body  parsed `/status` body
 * @returns {{ok: boolean, reason?: string}}
 */
function checkStatusHasIndexerBlock(body) {
    if (body === null || typeof body !== 'object') {
        return { ok: false, reason: 'the /status answer was not a JSON object' };
    }
    if (body.indexerBlock === undefined || body.indexerBlock === null) {
        return { ok: false, reason: 'the /status answer lacks indexerBlock' };
    }
    return { ok: true };
}

/**
 * Refuse a knob combination that makes an acceptance test flaky rather than failing.
 *
 * THE TWO SEAMS INTERACT, and nothing else in the venue notices. `forwardS` and
 * `batchWindowS` are independent regtest overrides turned all the way down so a drill
 * closes in seconds, and turned down far enough they stop describing a system the
 * acceptance ladder can measure. Both rules below are read off the code being driven,
 * not chosen:
 *
 * RULE A, `forwardS` must exceed the gossip hop. The leader stamps
 * `effective_time = now + forwardS` and signs it. A follower has to receive, verify and
 * store that row while the time is still in the future; below the hop the row is already
 * applicable when it arrives, and the follower's bound on the leader's choice is what
 * then rejects it. This is the regtest-scaled form of the protocol's own sizing of the
 * frozen 120 as federation gossip plus stream lag plus hub clock skew.
 *
 * RULE B, and WHICH rule B depends on how the hub keys a window, which is why the keying
 * is read off the hub rather than assumed:
 *
 *   SIGNED KEYING (`effective_time`, the shape shipped today). Every hub holding a row
 *   reads the same signed value, so all five partition the boundary identically and the
 *   straddle rule B guards against cannot happen. What carries the weight instead is not
 *   a second
 *   knob relation but a stronger reading of rule A: a row's effective time is its leader's
 *   clock plus the forward margin, so a row destined for a window is written a whole
 *   forward margin before that window can close. The margin therefore has to cover the hop
 *   twice over, once for the follower's future-time bound and once for the co-signer's
 *   rebuild to hold the same rows the leader's does, and both are already rule A. So there
 *   is NO window-versus-margin constraint under this keying, and asserting one would be
 *   inventing a rule the hub does not have.
 *
 *   WALL-CLOCK KEYING (`finalized_at`, kept because a venue may be pointed at an older
 *   hub). `finalized_at` is per-hub wall clock the schema explicitly allows two hubs to
 *   disagree on, so two stamps for one logical row can straddle a boundary and land it in
 *   different windows. The follower's completeness check forgives exactly that, but only
 *   inside `BOUNDARY_SKEW_S` of the boundary, and that band is CLAMPED TO A QUARTER OF THE
 *   WINDOW. A small window shrinks the band below the hop and an honest window
 *   intermittently loses its quorum. Intermittently is the whole problem: it reads as a
 *   venue defect rather than as a misconfigured knob. Stated in terms of the band rather
 *   than as a ratio between the two knobs, because the band is what the hub computes.
 *
 * @param {number} forwardS       ATTEST_RESPONSE_FORWARD_S_OVERRIDE the venue will set
 * @param {number} batchWindowS   ATTEST_BATCH_WINDOW_S_OVERRIDE the venue will set
 * @param {object} keying         `resolveWindowKeying()`'s verdict for the hub being driven
 * @param {number} [hopBudgetS]   the hop this venue budgets for
 */
function assertTimingInvariants(forwardS, batchWindowS, keying, hopBudgetS = GOSSIP_HOP_BUDGET_S) {
    const f = Number(forwardS), w = Number(batchWindowS), hop = Number(hopBudgetS);
    for (const [name, v] of [['forwardS', f], ['batchWindowS', w], ['hopBudgetS', hop]]) {
        if (!Number.isFinite(v) || v <= 0) {
            throw new Error('attestMirrorVenue: ' + name + ' must be a positive number, got ' + String(v));
        }
    }
    const key = keying && keying.key;
    if (key !== WINDOW_KEY_SIGNED && key !== WINDOW_KEY_WALL_CLOCK) {
        throw new Error('attestMirrorVenue: window keying must be the verdict of ' +
            'resolveWindowKeying(), got ' + JSON.stringify(keying));
    }

    if (!(f > hop)) {
        throw new Error('attestMirrorVenue: refusing to boot. The forward margin ' +
            'ATTEST_RESPONSE_FORWARD_S_OVERRIDE=' + f + 's does not exceed the ' + hop +
            's gossip hop this venue budgets for, so a follower can receive a mirror row whose ' +
            'signed effective time has already passed and reject it' +
            (key === WINDOW_KEY_SIGNED
                ? ', and a co-signer can rebuild a closing window without a row the leader ' +
                  'already holds. Under ' + WINDOW_KEY_SIGNED + ' keying the margin is the only ' +
                  'thing standing between the drill and both faults'
                : '') +
            '. Wanted forwardS > ' + hop + '; raise the margin or lower the hop budget deliberately.');
    }

    // The straddle only exists under wall-clock keying. Under the signed key the rows a
    // window holds are the same on every hub by construction, so there is no band to size.
    if (key === WINDOW_KEY_WALL_CLOCK) {
        const skew = Number(keying.boundarySkewS);
        if (!Number.isFinite(skew) || skew <= 0) {
            throw new Error('attestMirrorVenue: boundarySkewS must be a positive number under ' +
                WINDOW_KEY_WALL_CLOCK + ' keying, got ' + String(keying.boundarySkewS));
        }
        // The hub's own clamp, recomputed here rather than assumed, so this stays true if the
        // hub changes how it narrows the band.
        const band = Math.min(skew, Math.floor(w / 4));
        if (!(band >= hop)) {
            throw new Error('attestMirrorVenue: refusing to boot. With ' +
                'ATTEST_BATCH_WINDOW_S_OVERRIDE=' + w + 's the batch completeness band is ' +
                'min(BOUNDARY_SKEW_S ' + skew + ', floor(' + w + '/4) = ' + Math.floor(w / 4) + ') = ' +
                band + 's, which is under the ' + hop + 's gossip hop, so two hubs stamping one row ' +
                'either side of a window boundary will intermittently cost an honest window its ' +
                'quorum and redden the batch drill at random. Wanted a band >= ' + hop +
                ', i.e. batchWindowS >= ' + (4 * hop) + 's at this BOUNDARY_SKEW_S ' +
                '(forwardS is ' + f + 's).');
        }
    }
}

/**
 * How the hub being driven keys a batch window, or a refusal saying the invariant no
 * longer describes it.
 *
 * READ FROM THE HUB, never assumed, because a venue outlives the hub it was written
 * against: one keyed on `finalized_at`, the next on the signed `effective_time`, and a
 * guard pinned to either spelling refuses to boot on the other for want of a constant
 * that belongs to only one of them. Absence of `BOUNDARY_SKEW_S` is therefore not by
 * itself the signal, and neither is its presence: the window read is, so the verdict comes from the
 * column `selectWindowRows` actually filters on and the band is only collected once that
 * read says wall clock.
 *
 * Refused rather than defaulted when neither shape is recognizable. A third keying would
 * run the drill under an invariant checked against nothing, which is worse than the flake
 * the invariant exists to prevent.
 */
function resolveWindowKeying() {
    // A hub whose SQL lives under src/db/ reads its window through a named Database method,
    // so the column it filters on sits in that method's text rather than in selectWindowRows.
    // A hub without src/db/index.js keeps the SQL inline and needs no second read.
    let dbProto = null;
    try { dbProto = loadHubModule('src/db/index.js').prototype; } catch (internal) { dbProto = null; }
    return resolveWindowKeyingFrom(loadHubModule('src/attestation/batch_publisher.js'), dbProto);
}

// The environment keys the hub's credential resolver reads (`xchain-hub/src/lib/
// lib/hub_credentials.js resolveHubLlmAuth`). Only these are handed to the probe, so a
// signer WIF or an API key for another vendor riding in the same extra env never
// travels further than it has to.
const HUB_LLM_CREDENTIAL_KEYS = [
    'HUB_CLAUDE_CONFIG_DIR', 'HUB_CLAUDE_CODE_OAUTH_TOKEN', 'HUB_CLAUDE_DEFAULT_CONFIG_DIR',
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'HUB_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'
];

/**
 * The credential-bearing part of a hub child's environment, built from the same two inputs
 * `buildHubEnv` merges so the llm precondition and the children agree by construction.
 *
 * @param {string|null} claudeConfigDir  what the venue will set as HUB_CLAUDE_CONFIG_DIR
 * @param {object|null} extraEnv         the drill's `hubExtraEnv`, or the subset it will forward
 * @returns {object} a fresh env object; never logged, never written
 */
function hubCredentialEnv(claudeConfigDir, extraEnv) {
    const env = {};
    if (claudeConfigDir) env.HUB_CLAUDE_CONFIG_DIR = String(claudeConfigDir);
    for (const k of HUB_LLM_CREDENTIAL_KEYS) {
        if (extraEnv && extraEnv[k] != null && String(extraEnv[k]).trim() !== '') env[k] = String(extraEnv[k]);
    }
    return env;
}

/**
 * The real probes for `assertLlmAvailable`, one set for every drill's pre-check and the
 * venue's start-time check. The credential probe IS the hub's resolver: restating what
 * counts as a credential here would be a second copy that drifts.
 */
function llmProbes() {
    return {
        dirExists: (p) => { try { return fs.statSync(p).isDirectory(); } catch (internal) { return false; } },
        isExecutable: (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch (internal) { return false; } },
        resolveCredential: (env) => loadHubModule('src/lib/hub_credentials.js').resolveHubLlmAuth({ env: env })
    };
}

/**
 * Refuse an llm drill on a box that cannot serve one, naming which of the three things the
 * provider needs is missing: the credential directory (`HUB_CLAUDE_CONFIG_DIR`), a credential
 * the hub's own resolver accepts from the env the children receive (a directory that exists
 * is not one), and the `claude` binary on the PATH the children inherit, not an interactive one.
 * Pure, every probe injected; `llmProbes()` is the real set.
 *
 * @param {object} spec   `{claudeConfigDir, pathEnv, hubEnv}` as the hubs will receive them
 * @param {object} probes `{dirExists(path), isExecutable(path), resolveCredential(env) -> {ok}}`
 */
function assertLlmAvailable(spec, probes) {
    const dir     = spec && spec.claudeConfigDir;
    const pathEnv = String((spec && spec.pathEnv) || '');
    const hubEnv  = (spec && spec.hubEnv) || {};
    const missing = [];

    if (!dir) {
        missing.push('no credential directory is configured: the drill declares it needs the llm ' +
            'provider but nothing set HUB_CLAUDE_CONFIG_DIR, and this venue deliberately will not ' +
            "fall back to an interactive CLAUDE_CONFIG_DIR, because borrowing a human's store is " +
            'the thing to avoid');
    } else if (!probes.dirExists(dir)) {
        missing.push('the credential directory ' + dir + ' does not exist ON THIS BOX. The harness ' +
            'environment is shared across boxes, so a path configured for one of them reads as ' +
            'correct in a place where it is not');
    }

    // The hub's own verdict over the env its children get. A throwing resolver is a
    // missing credential, not a pass: the hub would have thrown at fetch time too.
    let resolved = null;
    try { resolved = typeof probes.resolveCredential === 'function' ? probes.resolveCredential(hubEnv) : null; }
    catch (internal) { resolved = null; }
    if (!resolved || resolved.ok !== true) {
        missing.push('no credential the hub can resolve from the environment its children receive ' +
            '(keys present: ' + (Object.keys(hubEnv).join(', ') || '<none>') + '). A directory ' +
            'that exists is not a credential: HUB_CLAUDE_CONFIG_DIR must hold a `.credentials.json` ' +
            'that carries a token, or HUB_CLAUDE_CODE_OAUTH_TOKEN must ride in the hub env (on ' +
            'the venue box: source the hub token env file before the drill)');
    }

    // Every PATH entry, in order, exactly as a child would resolve it.
    const entries = pathEnv.split(':').filter((p) => p.length > 0);
    if (!entries.some((p) => probes.isExecutable(p.replace(/\/+$/, '') + '/claude'))) {
        missing.push('the `claude` binary is not executable on the PATH THE HUBS WILL RECEIVE (' +
            (entries.length ? entries.join(':') : '<empty>') + '). An interactive shell may well ' +
            'resolve it; a hub child inherits this PATH and will not');
    }

    if (missing.length === 0) return;
    throw new Error('attestMirrorVenue: refusing to boot an llm drill. ' + missing.length +
        ' of the 3 things the llm provider needs ' + (missing.length === 1 ? 'is' : 'are') +
        ' missing here:\n  - ' + missing.join('\n  - ') +
        '\nRun this drill on a box that has ALL THREE, or extend the PATH the harness passes to its ' +
        'children. Do not copy credentials to make it work somewhere else.');
}

/**
 * The decision itself, over a publisher module rather than over a checkout.
 *
 * Split out so both keyings and both refusals are directly assertable: the venue resolves
 * exactly one hub, so a guard that could only call `resolveWindowKeying()` would be able
 * to test whichever shape that checkout happens to have and nothing else.
 *
 * @param {Function} pub      the hub's `AttestationBatchPublisher` module export
 * @param {object}   [dbProto] the hub's `Database.prototype`, when its SQL lives under src/db/
 */
function resolveWindowKeyingFrom(pub, dbProto) {
    const select = pub && pub.prototype && pub.prototype.selectWindowRows;
    let src      = typeof select === 'function' ? String(select) : '';
    // Follow every db method the window read delegates to, so a query that lives in the db
    // layer is still judged by the column it actually filters on.
    if (dbProto) {
        for (const m of src.matchAll(/\bdb\.([A-Za-z_$][\w$]*)\s*\(/g)) {
            if (typeof dbProto[m[1]] === 'function') src += '\n' + String(dbProto[m[1]]);
        }
    }
    const onSigned = /effective_time\s*>=\s*\?/.test(src);
    const onWall   = /finalized_at\s*>=\s*\?/.test(src);

    if (onSigned && !onWall) return { key: WINDOW_KEY_SIGNED, boundarySkewS: null };

    if (onWall && !onSigned) {
        const skew = Number(pub && pub.BOUNDARY_SKEW_S);
        if (!Number.isFinite(skew) || skew <= 0) {
            throw new Error('attestMirrorVenue: refusing to boot. The hub this venue resolves ' +
                'keys its batch window on finalized_at but exports no positive BOUNDARY_SKEW_S ' +
                '(got ' + String(pub && pub.BOUNDARY_SKEW_S) + '), so the completeness band this ' +
                'venue has to size against cannot be read. Re-derive the invariant against that ' +
                'hub, or point XCHAIN_HUB_PATH at the hub revision this venue is meant to drive.');
        }
        return { key: WINDOW_KEY_WALL_CLOCK, boundarySkewS: skew };
    }

    throw new Error('attestMirrorVenue: refusing to boot. The hub this venue resolves keys its ' +
        'batch window on neither effective_time alone nor finalized_at alone (' +
        (select ? 'its selectWindowRows matches ' + (onSigned && onWall ? 'both' : 'neither') :
            'it exposes no selectWindowRows') + '), so this venue\'s window invariant no longer ' +
        'describes it. Re-derive the invariant against that hub, or point XCHAIN_HUB_PATH at the ' +
        'hub revision this venue is meant to drive.');
}

/**
 * The environment one hub child is launched with.
 *
 * PURE, and every value that could carry a credential arrives as an argument
 * rather than being read here, so this function can be driven in a unit test
 * without a database and without ever holding a real secret.
 *
 * Three things in here are load-bearing and not obvious:
 *
 *   - `SIGNING_PRIVKEY_SECRET`, not `SIGNING_PRIVKEY_HEX`. Both names resolve
 *     (`xchain-hub/src/secret_env.js`), but the `_SECRET` spelling is the one an
 *     operator's redaction filter catches, and setting BOTH to different values
 *     is a hard error in the hub, so only one is set.
 *   - `HUB_API_KEY` is ABSENT, so `registervalidator` stays open; keyless
 *     writes must be DECLARED (`HUB_ALLOW_UNAUTHENTICATED`) or the hub won't boot.
 *   - `HUB_FEED_API_KEY` is set from `feedApiKey`. Without it a peer's catch-up
 *     walk gets 404, the hub never reports caught up, and its admission heights
 *     stay empty, so every height barrier parks. It also gates the snapshot route.
 *   - `P2P_VALIDATOR_ADDR` and every peer address name the DELAY PROXY's port,
 *     not the hub's own P2P port. See P2pDelayProxy for why the proxy is always
 *     in the path even when its delay is zero.
 */
function buildHubEnv(spec) {
    const s = spec || {};
    const required = ['dbName', 'apiPort', 'p2pPort', 'proxyPort', 'network', 'db'];
    if (s.keyless !== true) required.push('privkeyHex');
    for (const key of required) {
        if (s[key] === undefined || s[key] === null || s[key] === '') {
            throw new Error('attestMirrorVenue.buildHubEnv: missing required field ' + key);
        }
    }
    const env = {
        PATH: s.path || '',
        HOME: s.home || '',

        HUB_DB_HOST:   String(s.db.host),
        HUB_DB_PORT:   String(s.db.port),
        HUB_DB_NAME:   String(s.dbName),
        HUB_DB_USER:   String(s.db.user),
        HUB_DB_SECRET: String(s.db.pass),

        HUB_PORT:    String(s.apiPort),
        HUB_HOST:    '127.0.0.1',
        HUB_NETWORK: String(s.network),
        HUB_ALLOW_UNAUTHENTICATED: 'true',
        TELEMETRY_ENABLED: 'false',
        CORS_ORIGIN: 'http://localhost',

        P2P_PORT:            String(s.p2pPort),
        P2P_HOST:            '127.0.0.1',
        // The address peers dial, and the address this hub is registered under:
        // the proxy, so a delay injected there covers every connection that
        // terminates at this hub.
        P2P_VALIDATOR_ADDR:  '127.0.0.1:' + s.proxyPort,
        SEED_NODES:          (s.seedNodes || []).join(','),
        REQUIRE_SIGNATURES:  'true',
        P2P_HEARTBEAT_INTERVAL: '15000',
        P2P_RECONNECT_BASE: '2000',
        P2P_RECONNECT_MAX:  '60000',
        P2P_MSG_DEDUP_TTL:  '60000',
        P2P_MAX_PAYLOAD:    '1048576',
        // Every validator here shares 127.0.0.1, so the production per-IP cap of
        // 3 starves the mesh at N > 4 (the symptom is one signature and no
        // quorum, never a connection error). Same default MultiValidatorHub bakes.
        P2P_MAX_CONNECTIONS_PER_IP: String(s.maxConnectionsPerIp || Math.max(64, (s.hubCount || DEFAULT_HUB_COUNT) * 4)),

        // Required in validator mode; all hubs must share the value or their
        // oracle round numbering diverges.
        ORACLE_EPOCH_START: String(s.oracleEpochStart),

        // The chain's own BTC indexer: where the hubs read pending requests, the
        // stake behind each pubkey, and the capability snapshot a responsible set
        // is resolved from. Attestation stake is Bitcoin-only, so a hub with no
        // Bitcoin view resolves no responsible set at all.
        BTC_INDEXER_API_URL: String(s.btcIndexerApiUrl || ''),

        // Per-capability MIN_STAKE. A hub whose capability registry is live but
        // empty refuses to build a snapshot at all, by design, so this is
        // ordinary node configuration rather than a test lever.
        HUB_CAPABILITY_CONFIG: String(s.capabilityConfigPath || ''),

        // The regtest-only forward margin (see DEFAULT_FORWARD_S). The hub
        // refuses this key off regtest and THROWS on a non-integer on regtest, so
        // a typo fails loudly at boot rather than producing rows no verifier can
        // rebuild.
        ATTEST_RESPONSE_FORWARD_S_OVERRIDE: String(s.forwardS),

        // The batch cadence seam, on the same regtest-only pattern. Passed
        // through by xchain-node today; the hub gains its reader with the batch
        // publisher, so setting it here is forward wiring and inert until then.
        ATTEST_BATCH_WINDOW_S_OVERRIDE: String(s.batchWindowS),

        // ROUND CADENCE, and LOWERED ONLY. The hub reads both of these out of its
        // environment into `p2pConfig` (`api.js:403-404`), and their defaults are a
        // 15s request poll and a 120s round timeout. Those are right for a real
        // federation and expensive here: every widening step costs a round timeout, so
        // a responsible-set draw that includes a staked key belonging to no running hub
        // finalizes LATE rather than never, and a drill waiting ten minutes can time out
        // on a round that was going to succeed. At these values a widening step costs
        // seconds instead of two minutes, which speeds up every staking drill rather
        // than only the one that noticed.
        //
        // THE DIRECTION IS THE SAFETY ARGUMENT AND IT IS NOT SYMMETRIC.
        // `ATTESTATION_ROUND_TIMEOUT_MS` is read by BOTH the round engine and the
        // consensus engine, and the request-seen window is sized to sit OUTSIDE a live
        // round. RAISING it is the dangerous direction: a seen window nested inside a
        // still-pending round re-opens the request and pays a provider a second time
        // for the same fetch. LOWERING leaves the unchanged seen window comfortably
        // larger than the shorter round, so it is safe with respect to that coupling.
        // Never raise these here without raising the seen window with them.
        // DEFAULTED rather than required, so every existing caller of this builder keeps
        // working; the venue passes both explicitly. The defaults are the venue's own
        // lowered values, never the hub's, so a caller that omits them still gets the
        // fast cadence rather than the 120s round timeout.
        ATTESTATION_POLL_MS: String(s.attestationPollMs === undefined
            ? DEFAULT_ATTESTATION_POLL_MS : s.attestationPollMs),
        ATTESTATION_ROUND_TIMEOUT_MS: String(s.attestationRoundTimeoutMs === undefined
            ? DEFAULT_ATTESTATION_ROUND_TIMEOUT_MS : s.attestationRoundTimeoutMs),
        // Schema bootstrap DDL on a busy rail can outlast the hub's 30 s default.
        DB_QUERY_TIMEOUT: String(DEFAULT_HUB_DB_QUERY_TIMEOUT_MS)
    };
    // A keyless hub is a non-validator: it signs nothing, so it derives its own capability
    // snapshots from its Bitcoin view instead of waiting for a consensus writer.
    if (s.keyless !== true) env.SIGNING_PRIVKEY_SECRET = String(s.privkeyHex);
    if (s.btcIndexerApiKey) env.BTC_INDEXER_API_KEY = String(s.btcIndexerApiKey);
    if (s.feedApiKey) env.HUB_FEED_API_KEY = String(s.feedApiKey);
    // EXPLICIT ONLY, and never defaulted from an interactive CLAUDE_CONFIG_DIR: the llm
    // provider reads a real credential store, and a hub that silently picked up whichever
    // one the operator happened to be logged into would be borrowing a human's.
    if (s.claudeConfigDir) env.HUB_CLAUDE_CONFIG_DIR = String(s.claudeConfigDir);
    if (s.extraEnv) Object.assign(env, s.extraEnv);
    return env;
}

/**
 * The environment one indexer child is launched with.
 *
 * PURE, same contract as buildHubEnv.
 *
 * The three databases are three different things and conflating any two is the
 * classic mirror bug:
 *   INDEXER_DB_*  this node's own ledger, which it creates and owns;
 *   DECODER_DB_*  the chain in parsed form, borrowed read-only from the stack;
 *   HUB_DB_*      this node's local MIRROR, which hub_db_sync owns and re-pages
 *                 from the hub on every bootstrap. Pointing it at the hub's own
 *                 authoritative database would put the hub's rows under a
 *                 replication client that deletes and re-pages them.
 *
 * `HUB_API_URL` names WHICH hub this indexer follows, and it is the only thing
 * that makes two indexers on one federation see the mirror through two different
 * eyes.
 */
function buildIndexerEnv(spec) {
    const s = spec || {};
    for (const key of ['coin', 'network', 'apiPort', 'indexerDbName', 'mirrorDbName', 'hubApiUrl', 'db', 'decoder']) {
        if (s[key] === undefined || s[key] === null || s[key] === '') {
            throw new Error('attestMirrorVenue.buildIndexerEnv: missing required field ' + key);
        }
    }
    const graces = s.graces || {};
    const g = (v) => String(v === undefined || v === null ? DEFAULT_GRACE_S : v);
    const node    = s.node    || {};
    const tracker = s.tracker || {};
    const env = {
        PATH: s.path || '',
        HOME: s.home || '',

        INDEXER_COIN:     String(s.coin),
        INDEXER_NETWORK:  String(s.network),
        INDEXER_API_PORT: String(s.apiPort),
        INDEXER_ALLOW_UNAUTHENTICATED: 'true',

        DECODER_DB_HOST: String(s.decoder.host),
        DECODER_DB_PORT: String(s.decoder.port),
        DECODER_DB_NAME: String(s.decoder.name),
        DECODER_DB_USER: String(s.decoder.user),
        DECODER_DB_PASS: String(s.decoder.pass),

        INDEXER_DB_HOST: String(s.db.host),
        INDEXER_DB_PORT: String(s.db.port),
        INDEXER_DB_NAME: String(s.indexerDbName),
        INDEXER_DB_USER: String(s.db.user),
        INDEXER_DB_PASS: String(s.db.pass),

        HUB_DB_HOST: String(s.db.host),
        HUB_DB_PORT: String(s.db.port),
        HUB_DB_NAME: String(s.mirrorDbName),
        HUB_DB_USER: String(s.db.user),
        HUB_DB_PASS: String(s.db.pass),
        HUB_DB_SYNC_ENABLED: hubDbSyncEnv(s.hubDbSyncEnabled),
        HUB_API_URL: String(s.hubApiUrl),

        // Carried for parity with the replay rig, which sets them. Measured
        // 2026-09-03: no file under xchain-indexer/src reads any of the four; the
        // indexer reaches the chain through the decoder database and the tracker,
        // never through the coin node's RPC.
        NODE_URL:      String(node.host || '127.0.0.1'),
        NODE_PORT:     String(node.port || ''),
        NODE_USER:     String(node.user || ''),
        NODE_PASSWORD: String(node.pass || ''),

        UTXO_TRACKER_URL:      String(tracker.host || ''),
        UTXO_TRACKER_API_PORT: String(tracker.port || ''),

        // The mirror barriers, EVERY ONE OF THEM, generated from the indexer's own
        // grace table rather than listed here. Honoured on regtest only and ignored
        // with a loud warning elsewhere (`resolveWatermarkGrace`), so they cannot
        // travel to a real network.
        //
        // ALL OR NOTHING IS THE WHOLE POINT. The barriers sit in sequence in one block
        // loop, so the FIRST one whose grace is not turned down parks the block and the
        // ones after it are never reached. Turning down three of six left the block
        // parked on `anchor_attest_barrier` at its frozen 120s, which on a chain stamped
        // at about wall clock is never satisfiable, and made the attest-response barrier
        // this venue exists to drive permanently unobservable. Generating the set means a
        // seventh barrier cannot be silently missed the same way.
        ...graceEnv(graces),

        // The push outbox's default first retry is 30s, which on a venue driving
        // a response in seconds is the difference between a mirror that keeps up
        // with the block loop and one that does not.
        HUB_PUSH_RETRY_INTERVAL_MS: '2000',
        HUB_PUSH_RETRY_BASE_MS:     '2000',
        HUB_DB_SYNC_POLL_INTERVAL:  '5000',

        CORS_ORIGIN: 'http://localhost'
    };
    if (s.feeDestination) {
        env['XCHAIN_FEE_DESTINATION_' + String(s.coin) + '_' + String(s.network).toUpperCase()] = String(s.feeDestination);
        env.FEE_DESTINATION = String(s.feeDestination);
    }
    if (s.indexerApiKey) env.INDEXER_API_KEY = String(s.indexerApiKey);
    // The followed hub's feed key, which its snapshot route and subscribe socket
    // demand once the hub carries one (see buildHubEnv).
    if (s.hubFeedApiKey) env.HUB_FEED_API_KEY = String(s.hubFeedApiKey);
    if (s.extraEnv) Object.assign(env, s.extraEnv);
    return env;
}

/**
 * The indexer whose followed hub is OUTSIDE a request's responsible set.
 *
 * This is the dissemination test's whole premise: a hub that never ran the round
 * can only have learned the response from `ATTEST_RESULT` gossip, so an indexer
 * following it reaching the identical applied state is the proof that the mirror
 * carries the result rather than the round doing so.
 *
 * Pubkey comparison is case-insensitive because the responsible set arrives in
 * three spellings across this codebase (the hub's registration, the ranking's
 * lower-cased form, and a mirror row's `signer_pubkeys`), and a case mismatch
 * would silently report every indexer as outside the set, which is the failure
 * mode that makes a dissemination test pass without testing anything.
 *
 * Throws when every indexer is inside: that is a venue the test cannot be run
 * on, and returning null would let the caller quietly skip its own assertion.
 */
function pickOutsideIndexer(indexers, responsiblePubkeys) {
    const inSet = new Set((responsiblePubkeys || []).map((p) => String(p).toLowerCase()));
    if (inSet.size === 0) {
        throw new Error('attestMirrorVenue: an empty responsible set cannot place any indexer outside it');
    }
    const outside = (indexers || []).filter((ix) => !inSet.has(String(ix && ix.hubPubkey).toLowerCase()));
    if (outside.length === 0) {
        throw new Error('attestMirrorVenue: every indexer follows a hub inside the responsible set (' +
            (indexers || []).map((ix) => String(ix.hubPubkey).slice(0, 16)).join(', ') +
            '); the dissemination leg cannot be driven on this request');
    }
    return outside[0];
}

// ---------------------------------------------------------------------------
// The P2P delay proxy
// ---------------------------------------------------------------------------

/**
 * A byte-level TCP relay in front of one hub's P2P listener, with a settable
 * per-chunk delay.
 *
 * WHY A PROXY RATHER THAN AN ENV KNOB OR A SIGNAL. Three options were available
 * and only this one delays the right thing:
 *
 *   - An env knob the hub already honours: there is none. The gossip send is an
 *     unconditional `peerManager.broadcast('ATTEST_RESULT', ...)` with no delay,
 *     jitter or hold seam anywhere on the path, and inventing one would put a
 *     test lever inside a consensus engine.
 *   - SIGSTOP on the hub process: it works, and it is kept below as
 *     `freezeHub`, but it freezes the hub's HTTP surface too. An indexer
 *     following a frozen hub then stops receiving the mirror STREAM as well as
 *     the gossip, so its barrier would hold for the wrong reason and the
 *     assertion would pass without demonstrating anything about the forward
 *     margin.
 *   - This proxy: it delays only the P2P bytes. The hub keeps serving
 *     `/hub-db/*`, its followed indexer keeps its mirror stream, and the ONLY
 *     thing running late is the gossiped row.
 *
 * P2P messages are signed at the application layer, so a pass-through relay
 * changes nothing a verifier can see; the delay is indistinguishable from a slow
 * link, which is what it is modelling.
 *
 * ORDER IS PRESERVED. Each direction chains its chunks onto the previous one's
 * timer rather than scheduling them independently, so a delay change mid-stream
 * cannot reorder a WebSocket frame into gibberish.
 *
 * SCOPE, stated exactly: the proxy fronts hub i's LISTENER, so it holds every
 * byte on a connection a peer dialled INTO hub i. A connection hub i dialled out
 * on terminates at another hub's proxy and is held by that one instead. Pass
 * `inboundOnlyHubs: [i]` to start() to give hub i no seed nodes at all, which
 * makes every connection it has inbound and the delay therefore total.
 */
class P2pDelayProxy {

    constructor(listenPort, targetPort, label) {
        this.listenPort = listenPort;
        this.targetPort = targetPort;
        this.label      = label || ('p2p:' + listenPort);
        this.delayMs    = 0;
        this['_server']    = null;
        this['_sockets']   = new Set();
    }

    async start() {
        await new Promise((resolve, reject) => {
            this['_server'] = net.createServer((client) => this['_wire'](client));
            this['_server'].once('error', reject);
            this['_server'].listen(this.listenPort, '127.0.0.1', () => {
                this['_server'].removeListener('error', reject);
                resolve();
            });
        });
    }

    setDelay(ms) {
        const v = Number(ms);
        if (!Number.isFinite(v) || v < 0) throw new Error('attestMirrorVenue: delay must be a non-negative number of ms');
        this.delayMs = v;
    }

    ['_wire'](client) {
        const upstream = net.connect(this.targetPort, '127.0.0.1');
        this['_sockets'].add(client);
        this['_sockets'].add(upstream);
        const drop = () => {
            for (const s of [client, upstream]) {
                this['_sockets'].delete(s);
                try { s.destroy(); } catch (internal) { /* already gone */ }
            }
        };
        this['_relay'](client, upstream, drop);
        this['_relay'](upstream, client, drop);
        client.on('error', drop);
        upstream.on('error', drop);
    }

    ['_relay'](from, to, drop) {
        let chain = Promise.resolve();
        from.on('data', (chunk) => {
            const held = this.delayMs;
            chain = chain.then(async () => {
                if (held > 0) await sleep(held);
                if (!to.destroyed) to.write(chunk);
            });
        });
        // The close is chained too: closing the far side ahead of the bytes still
        // held would silently drop exactly the traffic the delay is modelling.
        from.on('end', () => { chain = chain.then(() => { try { to.end(); } catch (internal) { drop(); } }); });
        from.on('close', () => { chain = chain.then(drop); });
    }

    async stop() {
        for (const s of this['_sockets']) { try { s.destroy(); } catch (internal) { /* already gone */ } }
        this['_sockets'].clear();
        if (this['_server']) {
            await new Promise((resolve) => this['_server'].close(resolve));
            this['_server'] = null;
        }
    }
}

// ---------------------------------------------------------------------------
// The hub-DB mirror proxy: a per-table, per-edge withhold and delay
// ---------------------------------------------------------------------------

/**
 * WHY THIS EXISTS, and why nothing coarser will do. Operator ruling 2026-09-04.
 *
 * The mirror barriers sit in SEQUENCE in one block loop and every one of them
 * reads the SAME global stream watermark, differing only in the grace it adds. So
 * stopping a hub starves all of them at once and the earliest in the loop,
 * `anchor_attest_barrier`, reports first: `attest_response_sync_barrier` can never
 * be the observed stall class that way, which is precisely why AT0's last clause
 * could not be driven. What is needed instead is a fault that starves ONE TABLE of
 * ONE indexer's mirror while leaving every other table, every other barrier and
 * every other hub untouched.
 *
 * WHERE IT HAS TO SIT. An indexer reaches its hub's mirror through exactly one
 * coordinate, `HUB_API_URL`: the snapshot route is `<hubUrl>/hub-db/snapshot/<table>`
 * and the live stream is `ws://<host>/hub-db/subscribe` derived from the same value
 * (`xchain-indexer/src/hub/hub_db_sync.js`). One proxy in front of that value therefore
 * governs the whole mirror for one indexer, and pointing only that indexer at it is
 * what makes the fault per-edge rather than per-hub: indexer 0's feed of hub 2 can
 * be starved while indexer 1 reads the same hub normally.
 *
 * WHAT IT MUST NOT TOUCH, stated because conflating these is how a test proves the
 * wrong thing. It does not touch the hub's own database writes, and it does not
 * touch P2P gossip. A hub behind this proxy still reaches quorum, still writes its
 * row and still gossips it to its peers; only what the mirror SERVES to one
 * follower changes. Delaying gossip specifically is a different lever and it is
 * `P2pDelayProxy` above.
 *
 * THE TWO FIELDS IT ALWAYS PASSES THROUGH are what make this surgical rather than
 * blunt, and they were measured before this was written:
 *   - `watermark`: the bootstrap takes each table's mark from the last page it
 *     fetches and advances the global stream watermark to the MINIMUM across every
 *     table, after which live advancement rides the hub's heartbeat, gated on the
 *     bootstrap having drained. Suppress the watermark and every barrier starves,
 *     which is the blunt failure this exists to avoid.
 *   - `schema_version`: a mismatch parks the WHOLE mirror by design, and an absent
 *     value would read as an older hub.
 * An empty `rows` array with both fields intact is a legitimate, fully drained
 * "nothing new for you" answer, so the mirror stays live and every other barrier
 * stays satisfied while the withheld table alone starves.
 *
 * COMPRESSION IS REFUSED ON PURPOSE. The proxy strips `Sec-WebSocket-Extensions`
 * from the upgrade request, so the hub cannot negotiate permessage-deflate and
 * every server frame arrives as readable text. Without that the frames would be
 * compressed and the table name unreadable, and the alternative was taking a new
 * WebSocket dependency into this repo for a test lever.
 */

// Filter modes. `withhold` suppresses indefinitely; `delay` releases each row a
// fixed time after the proxy first saw it.
const MIRROR_WITHHOLD = 'withhold';
const MIRROR_DELAY    = 'delay';

// Verdicts for one row or one stream event.
const MIRROR_PASS = 'pass';
const MIRROR_DROP = 'drop';
const MIRROR_HOLD = 'hold';

/**
 * The table a hub-DB snapshot request is asking for, or null for any other path.
 *
 * Deliberately strict about the prefix: the proxy must not filter a path that
 * merely contains the words, and it must leave `/hub-db/subscribe` alone (that is
 * the socket, handled on the upgrade).
 */
function snapshotTableOf(reqUrl) {
    const p = String(reqUrl || '').split('?')[0];
    const m = /^\/hub-db\/snapshot\/([A-Za-z0-9_]+)$/.exec(p);
    return m ? m[1] : null;
}

/**
 * What happens to one row or one row event of a filtered table.
 *
 * PURE, and the only place the two modes are interpreted, so the REST half and
 * the WebSocket half of this proxy can never disagree about what a filter means.
 *
 * @param {object|null} filter       `{mode, delayMs}` or null for unfiltered
 * @param {number}      firstSeenMs  when this proxy first observed the row
 * @param {number}      nowMs        now
 * @returns {'pass'|'drop'|'hold'}
 */
function mirrorFilterVerdict(filter, firstSeenMs, nowMs) {
    if (!filter) return MIRROR_PASS;
    if (filter.mode === MIRROR_WITHHOLD) return MIRROR_DROP;
    if (filter.mode === MIRROR_DELAY) {
        // Refused BY NAME before Number(), which turns null and '' into 0: a row whose
        // first-seen is unknown would otherwise look infinitely old and be served
        // immediately, which is a fault injector failing OPEN. Holding is the safe
        // direction, because a held row shows up as an unmet condition rather than as
        // a barrier that silently never fired.
        const unreadable = (v) => v === null || v === undefined || v === '' || typeof v === 'boolean';
        if (unreadable(firstSeenMs) || unreadable(filter.delayMs)) return MIRROR_HOLD;
        const first = Number(firstSeenMs);
        const delay = Number(filter.delayMs);
        if (!Number.isFinite(first) || !Number.isFinite(delay)) return MIRROR_HOLD;
        return (Number(nowMs) - first >= delay) ? MIRROR_PASS : MIRROR_HOLD;
    }
    throw new Error('attestMirrorVenue: unknown mirror filter mode ' + JSON.stringify(filter && filter.mode));
}

/**
 * A snapshot response body with the filtered table's rows removed.
 *
 * Returns a NEW object; `watermark`, `schema_version` and `table` are carried over
 * verbatim for the reasons in the header, and `count` is corrected to what is
 * actually being served so the body stays internally consistent.
 *
 * `seen` is the proxy's first-seen ledger, keyed by row id, and is updated here
 * because the REST path is usually where a row is observed first.
 */
function filterSnapshotBody(body, table, filter, seen, nowMs) {
    if (!body || !Array.isArray(body.rows) || !filter) return { body: body, held: 0 };
    const kept = [];
    let held = 0;
    for (const row of body.rows) {
        const key = table + ':' + String(row && row.id);
        if (!seen.has(key)) seen.set(key, nowMs);
        const verdict = mirrorFilterVerdict(filter, seen.get(key), nowMs);
        if (verdict === MIRROR_PASS) kept.push(row);
        else held++;
    }
    const out = Object.assign({}, body);
    out.rows  = kept;
    out.count = kept.length;
    return { body: out, held: held };
}

/**
 * Read whole server-to-client WebSocket frames out of a buffer.
 *
 * PURE. Returns the frames it could delimit and whatever tail bytes remain, so a
 * caller can carry the tail into the next chunk. Server frames are unmasked by
 * protocol, so nothing here needs to unmask; and because the proxy forwards the
 * ORIGINAL bytes rather than re-encoding, a frame it does not understand is
 * forwarded intact instead of being mangled.
 *
 * `text` is the decoded payload only for a complete, unfragmented text frame,
 * which is the only shape this proxy filters. Everything else is `opaque`.
 */
function readServerFrames(buf) {
    const frames = [];
    let off = 0;
    while (off + 2 <= buf.length) {
        const b0 = buf[off];
        const b1 = buf[off + 1];
        const fin    = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let headerLen = 2;
        if (len === 126) {
            if (off + 4 > buf.length) break;
            len = buf.readUInt16BE(off + 2);
            headerLen = 4;
        } else if (len === 127) {
            if (off + 10 > buf.length) break;
            const big = buf.readBigUInt64BE(off + 2);
            // A frame this large is not something the hub's broadcaster produces; refuse
            // to buffer it rather than allocating against a wire value.
            if (big > BigInt(64 * 1024 * 1024)) return { frames: frames, rest: buf.subarray(off), overlong: true };
            len = Number(big);
            headerLen = 10;
        }
        if (masked) headerLen += 4;
        const total = headerLen + len;
        if (off + total > buf.length) break;
        const bytes = buf.subarray(off, off + total);
        let text = null;
        if (fin && opcode === 0x1 && !masked) {
            text = bytes.subarray(headerLen).toString('utf8');
        }
        frames.push({ bytes: bytes, opcode: opcode, fin: fin, text: text, opaque: text === null });
        off += total;
    }
    return { frames: frames, rest: buf.subarray(off) };
}

/**
 * The table one stream frame concerns, or null when the frame is not a row event.
 *
 * `row:inserted` and `row:deleted` are the only frames that carry table data; a
 * `ready` or `watermark` frame must always pass, and returning null here is what
 * guarantees that.
 */
function mirrorFrameTable(text) {
    let event = null;
    try { event = JSON.parse(text); } catch (internal) { return null; }
    if (!event || (event.type !== 'row:inserted' && event.type !== 'row:deleted')) return null;
    return event.table ? String(event.table) : null;
}

// ---------------------------------------------------------------------------
// The height pin: freezing one follower's view of the hub's admission heights
// ---------------------------------------------------------------------------

/**
 * WHY A PIN AND NOT A WITHHOLD. Withholding a table cannot hold a watermark-keyed
 * member at all: `filterSnapshotBody` and `_forwardFrame` above pass `watermark`,
 * `ready` and `schema_version` through by design, which is exactly what keeps the
 * other barriers satisfied. A member gated on a HEIGHT is therefore unreachable by
 * the row levers, and the only fault that reaches it is a follower whose height
 * watermark stops advancing while everything else keeps flowing.
 *
 * THE THREE CARRIERS, and all three or nothing. The same `heights` map rides:
 *   - the `watermark` heartbeat frame (live advancement),
 *   - the `ready` frame (every reconnect re-establishes the baseline from it),
 *   - all ten `/hub-db/snapshot/<table>` pages (poll-mode bootstrap has no socket
 *     at all and reads its baseline from these).
 * Pin one and skip another and the follower re-reads the true height the first
 * time it reconnects or polls, the block commits, and the leg reads GREEN for the
 * wrong reason. That is why the pin is armed on the proxy rather than on a
 * carrier, and why `assertMirrorHeightPinObserved` exists.
 *
 * WHAT IT DOES NOT TOUCH: `ts`, `max_ids`, `watermark`, `watermark_interval_ms`,
 * `schema_version`, `rows` and `count` are all carried verbatim. The stream-stall
 * detector and the liveness stamp read `ts`, so a pin that froze it would stall the
 * stream instead of the member, and every barrier would starve at once.
 *
 * PRESENT KEYS ONLY, deliberately. The pin overlays entries whose table AND chain
 * are already in the served map; it never creates a table, a chain or the `heights`
 * object itself. A hub that does not publish a height for a table is telling the
 * follower something (the legacy, height-free rule applies), and a proxy that
 * manufactured one would be testing a wire shape no hub produces. Every entry that
 * found nothing to overlay is counted as `unmatched` and every payload with no
 * `heights` at all is counted as `absent`, so the no-op is loud rather than silent:
 * until the hub-side producer ships, an armed pin on this venue reports `absent` on
 * every carrier and `pinned: 0`, which is the signal, not a pass.
 */

/**
 * One payload with the pinned heights overlaid.
 *
 * PURE, and the single interpretation of a pin, so the REST half, the watermark
 * frame and the ready frame cannot disagree about what pinning means.
 *
 * @param {object|null} payload  a parsed snapshot body or stream frame
 * @param {object|null} pin      `{table: {chain: height}}`, or null for unarmed
 * @returns {{payload: object, pinned: number, unmatched: number, absent: boolean, changed: boolean}}
 */
function pinHeightsInPayload(payload, pin) {
    const none = { payload: payload, pinned: 0, unmatched: 0, absent: false, changed: false };
    if (!pin || typeof pin !== 'object') return none;
    const pinTables = Object.keys(pin);
    if (pinTables.length === 0) return none;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return none;

    const heights = payload.heights;
    // Absent is a RESULT, not an error: the pin is armed against a hub that may not
    // publish heights yet, and the caller needs to be able to tell "nothing to pin"
    // from "pinned nothing".
    if (!heights || typeof heights !== 'object' || Array.isArray(heights)) {
        return { payload: payload, pinned: 0, unmatched: pinTables.length, absent: true, changed: false };
    }

    let pinned = 0;
    let unmatched = 0;
    const nextHeights = Object.assign({}, heights);
    for (const table of pinTables) {
        const served = heights[table];
        const wanted = pin[table];
        if (!served || typeof served !== 'object' || Array.isArray(served) ||
            !wanted || typeof wanted !== 'object') {
            unmatched += (wanted && typeof wanted === 'object') ? Object.keys(wanted).length : 1;
            continue;
        }
        const nextTable = Object.assign({}, served);
        for (const chain of Object.keys(wanted)) {
            if (!Object.prototype.hasOwnProperty.call(served, chain)) { unmatched++; continue; }
            nextTable[chain] = wanted[chain];
            pinned++;
        }
        nextHeights[table] = nextTable;
    }
    if (pinned === 0) return { payload: payload, pinned: 0, unmatched: unmatched, absent: false, changed: false };
    // A NEW object, like filterSnapshotBody: the caller may still hold the original
    // and nothing in this proxy may mutate a payload it is only passing along.
    return {
        payload: Object.assign({}, payload, { heights: nextHeights }),
        pinned: pinned, unmatched: unmatched, absent: false, changed: true,
    };
}

// The two stream frames that carry a heights map. A row event never does, and a
// frame this does not name is forwarded as its original bytes.
const HEIGHT_PIN_FRAME_TYPES = Object.freeze(['watermark', 'ready']);

/**
 * One stream frame's text with the pinned heights overlaid, or null text when the
 * frame is not a heights carrier and must be forwarded untouched.
 *
 * @returns {{text: string|null, type: string|null, pinned: number, unmatched: number, absent: boolean}}
 */
function pinHeightsInFrameText(text, pin) {
    const none = { text: null, type: null, pinned: 0, unmatched: 0, absent: false };
    let event = null;
    try { event = JSON.parse(text); } catch (internal) { return none; }
    if (!event || typeof event !== 'object') return none;
    const type = String(event.type || '');
    if (!HEIGHT_PIN_FRAME_TYPES.includes(type)) return none;
    const out = pinHeightsInPayload(event, pin);
    return {
        text: out.changed ? JSON.stringify(out.payload) : null,
        type: type, pinned: out.pinned, unmatched: out.unmatched, absent: out.absent,
    };
}

/**
 * A server-to-client text frame for `text`.
 *
 * Needed because a pinned frame is the one thing this proxy re-encodes rather than
 * forwarding verbatim. Server frames are never masked, and the three length forms
 * are the protocol's; `readServerFrames` above is the reader this must round-trip
 * with.
 */
function encodeServerTextFrame(text) {
    const payload = Buffer.from(String(text), 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
        header = Buffer.from([0x81, len]);
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81; header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81; header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
}

/**
 * An HTTP-plus-WebSocket proxy in front of one hub's API port, with a per-table
 * withhold and delay on the hub-DB mirror.
 *
 * Explicit only: with no filter armed it is a transparent relay, and it must be
 * asked for a table by name. Releasable mid-run, because a wedge test has to show
 * the indexer RESUMING and converging with its peer, not merely stalling.
 */
class HubDbMirrorProxy {

    constructor(listenPort, targetPort, label) {
        this.listenPort = listenPort;
        this.targetPort = targetPort;
        this.label      = label || 'mirror-proxy';
        this.filters    = new Map();   // table -> {mode, delayMs}
        this.seen       = new Map();   // 'table:id' -> first-seen ms
        // The height pin: null when unarmed, else {table: {chain: height}}. See the
        // height-pin header above for why it is proxy-wide rather than per carrier.
        this.heightPin  = null;
        this.stats      = { snapshotRowsHeld: 0, framesDropped: 0, framesHeld: 0, opaqueFrames: 0 };
        // Per CARRIER, because "the pin worked" is a claim about all three of them and
        // a leg that saw only the heartbeat has not held a reconnect or a poll-mode
        // bootstrap. `absent` counts carriers that arrived with no `heights` map at all.
        this.heightPinStats = {
            watermark: { pinned: 0, unmatched: 0, absent: 0, frames: 0 },
            ready:     { pinned: 0, unmatched: 0, absent: 0, frames: 0 },
            snapshot:  { pinned: 0, unmatched: 0, absent: 0, frames: 0 },
        };
        this['_server']    = null;
        this['_sockets']   = new Set();
        this['_timers']    = new Set();
    }

    async start() {
        this['_server'] = http.createServer((req, res) => this['_proxyHttp'](req, res));
        this['_server'].on('upgrade', (req, socket) => this['_proxyUpgrade'](req, socket));
        await new Promise((resolve, reject) => {
            this['_server'].once('error', reject);
            this['_server'].listen(this.listenPort, '127.0.0.1', () => {
                this['_server'].removeListener('error', reject);
                resolve();
            });
        });
    }

    get url() { return 'http://127.0.0.1:' + this.listenPort; }

    // ---- the levers -----------------------------------------------------

    /** Serve nothing for `table`, on this edge only, until released. */
    withholdTable(table) {
        this.filters.set(String(table), { mode: MIRROR_WITHHOLD });
    }

    /** Hold every row of `table` for `ms` past when the proxy first saw it. */
    delayTable(table, ms) {
        const delayMs = Number(ms);
        if (!Number.isFinite(delayMs) || delayMs < 0) {
            throw new Error('attestMirrorVenue: a mirror delay must be a non-negative number of ms');
        }
        this.filters.set(String(table), { mode: MIRROR_DELAY, delayMs: delayMs });
    }

    /**
     * Stop filtering `table`.
     *
     * RECONNECT IS THE DEFAULT AND IT MATTERS. Rows withheld from the live stream
     * are gone from it: the hub does not resend them, so releasing alone would
     * leave this indexer permanently missing the row and diverging, which is a
     * fault the test injected rather than one it found. Dropping the socket makes
     * the indexer's own reconnect path re-run the bootstrap, and
     * `attestation_responses` is a FULL_REPAGE table whose drain re-pages from
     * id 0, so the withheld rows arrive through the node's ordinary recovery.
     */
    releaseTable(table, opts) {
        const o = opts || {};
        this.filters.delete(String(table));
        if (o.reconnect !== false) this.dropSockets();
    }

    releaseAll(opts) {
        this.filters.clear();
        this.heightPin = null;
        if (!opts || opts.reconnect !== false) this.dropSockets();
    }

    /**
     * Freeze this edge's view of the hub's admission heights at `map`
     * (`{table: {chain: height}}`), on all three carriers, until released.
     *
     * Rows, `ts` and every other field keep flowing: this is the only lever that can
     * hold a height-keyed member while the mirror stays live. Re-arming replaces the
     * whole map rather than merging, so a leg cannot leave half of a previous pin in
     * place by accident.
     */
    pinHeights(map) {
        if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length === 0) {
            throw new Error('attestMirrorVenue: a height pin must be a non-empty {table: {chain: height}} map');
        }
        for (const [table, chains] of Object.entries(map)) {
            if (!chains || typeof chains !== 'object' || Array.isArray(chains) || Object.keys(chains).length === 0) {
                throw new Error('attestMirrorVenue: height pin for table ' + JSON.stringify(table) +
                    ' must be a non-empty {chain: height} map');
            }
            for (const [chain, height] of Object.entries(chains)) {
                if (!Number.isFinite(Number(height))) {
                    throw new Error('attestMirrorVenue: height pin ' + table + '.' + chain +
                        ' is not a finite height: ' + JSON.stringify(height));
                }
            }
        }
        this.heightPin = map;
    }

    /**
     * Stop pinning heights.
     *
     * NO RECONNECT BY DEFAULT, and that is the opposite of `releaseTable` on purpose:
     * nothing was withheld, so nothing has to be re-paged. The next heartbeat carries
     * the hub's true heights and the follower advances on its own, which is the
     * recovery a leg wants to observe. Pass `{reconnect: true}` to cut the socket
     * anyway, for the leg that wants the baseline re-established through `ready`.
     */
    releaseHeights(opts) {
        this.heightPin = null;
        if (opts && opts.reconnect === true) this.dropSockets();
    }

    /** Cut every proxied connection, so the client reconnects and re-bootstraps. */
    dropSockets() {
        for (const s of this['_sockets']) { try { s.destroy(); } catch (internal) { /* already gone */ } }
        this['_sockets'].clear();
    }

    // ---- plumbing -------------------------------------------------------

    ['_proxyHttp'](req, res) {
        const table  = snapshotTableOf(req.url);
        const filter = table ? this.filters.get(table) : null;
        const headers = Object.assign({}, req.headers);
        headers.host = '127.0.0.1:' + this.targetPort;
        // Identity encoding, so a filtered body is readable rather than compressed.
        headers['accept-encoding'] = 'identity';

        const upstream = http.request({
            host: '127.0.0.1', port: this.targetPort, method: req.method,
            path: req.url, headers: headers,
        }, (up) => {
            const chunks = [];
            up.on('data', (c) => chunks.push(c));
            up.on('end', () => {
                const raw = Buffer.concat(chunks);
                // The height pin applies to EVERY snapshot page, filtered or not: a
                // poll-mode bootstrap reads its height baseline from pages whose rows
                // nothing is withholding. With neither lever armed this stays the
                // verbatim relay it has always been.
                const pinning = table && this.heightPin;
                if ((!filter && !pinning) || up.statusCode !== 200) {
                    res.writeHead(up.statusCode, this['_forwardableHeaders'](up.headers));
                    return res.end(raw);
                }
                let parsed = null;
                try { parsed = JSON.parse(raw.toString('utf8')); } catch (internal) { parsed = null; }
                if (!parsed) {
                    res.writeHead(up.statusCode, this['_forwardableHeaders'](up.headers));
                    return res.end(raw);
                }
                const filtered = filterSnapshotBody(parsed, table, filter, this.seen, Date.now());
                this.stats.snapshotRowsHeld += filtered.held;
                let served = filtered.body;
                let rewritten = !!filter;
                if (pinning) {
                    const pinnedOut = pinHeightsInPayload(served, this.heightPin);
                    this['_tallyHeightPin']('snapshot', pinnedOut);
                    served = pinnedOut.payload;
                    rewritten = rewritten || pinnedOut.changed;
                }
                // A pin that changed nothing forwards the ORIGINAL bytes rather than a
                // re-serialized copy: re-encoding a page this proxy had no reason to
                // touch is how a wire-precision difference gets blamed on the hub.
                if (!rewritten) {
                    res.writeHead(up.statusCode, this['_forwardableHeaders'](up.headers));
                    return res.end(raw);
                }
                const body = Buffer.from(JSON.stringify(served), 'utf8');
                const out = this['_forwardableHeaders'](up.headers);
                out['content-length'] = String(body.length);
                res.writeHead(up.statusCode, out);
                res.end(body);
            });
        });
        upstream.on('error', () => { try { res.destroy(); } catch (internal) { /* client gone */ } });
        req.pipe(upstream);
    }

    // Content-length is recomputed for a filtered body and transfer-encoding cannot
    // survive a buffered rewrite, so both are dropped here and set deliberately.
    ['_forwardableHeaders'](headers) {
        const out = {};
        for (const [k, v] of Object.entries(headers || {})) {
            const key = k.toLowerCase();
            if (key === 'content-length' || key === 'transfer-encoding' || key === 'content-encoding') continue;
            out[key] = v;
        }
        return out;
    }

    ['_proxyUpgrade'](req, socket) {
        const upstream = net.connect(this.targetPort, '127.0.0.1');
        this['_sockets'].add(socket);
        this['_sockets'].add(upstream);

        const lines = [req.method + ' ' + req.url + ' HTTP/1.1'];
        for (const [k, v] of Object.entries(req.headers)) {
            // See the header: refusing the extension negotiation is what keeps every
            // server frame readable, and it is the only header this proxy rewrites.
            if (k.toLowerCase() === 'sec-websocket-extensions') continue;
            if (k.toLowerCase() === 'host') { lines.push('host: 127.0.0.1:' + this.targetPort); continue; }
            lines.push(k + ': ' + v);
        }
        upstream.write(lines.join('\r\n') + '\r\n\r\n');

        // Client to hub is never inspected: those frames are masked, and nothing this
        // proxy models happens in that direction.
        socket.pipe(upstream);

        let handshakeDone = false;
        let buffered = Buffer.alloc(0);
        upstream.on('data', (chunk) => {
            if (!handshakeDone) {
                buffered = Buffer.concat([buffered, chunk]);
                const end = buffered.indexOf('\r\n\r\n');
                if (end === -1) return;
                const head = buffered.subarray(0, end + 4);
                this['_write'](socket, head);
                buffered = buffered.subarray(end + 4);
                handshakeDone = true;
            } else {
                buffered = Buffer.concat([buffered, chunk]);
            }
            const read = readServerFrames(buffered);
            buffered = read.rest;
            for (const frame of read.frames) this['_forwardFrame'](socket, frame);
        });

        const close = () => {
            this['_sockets'].delete(socket);
            this['_sockets'].delete(upstream);
            try { socket.destroy(); } catch (internal) { /* already gone */ }
            try { upstream.destroy(); } catch (internal) { /* already gone */ }
        };
        socket.on('error', close);
        socket.on('close', close);
        upstream.on('error', close);
        upstream.on('close', close);
    }

    ['_forwardFrame'](socket, frame) {
        if (frame.opaque) {
            // Fragmented, binary or control: forwarded untouched. Counted so a drill
            // that expected to filter something can tell that it never saw text.
            this.stats.opaqueFrames++;
            return this['_write'](socket, frame.bytes);
        }
        // The height pin is read BEFORE the row filters, because the frames it rewrites
        // (`watermark`, `ready`) are precisely the ones `mirrorFrameTable` returns null
        // for and which therefore pass straight through below.
        if (this.heightPin) {
            const pinned = pinHeightsInFrameText(frame.text, this.heightPin);
            if (pinned.type) {
                this['_tallyHeightPin'](pinned.type, pinned);
                if (pinned.text !== null) return this['_write'](socket, encodeServerTextFrame(pinned.text));
                return this['_write'](socket, frame.bytes);
            }
        }

        const table = mirrorFrameTable(frame.text);
        const filter = table ? this.filters.get(table) : null;
        if (!filter) return this['_write'](socket, frame.bytes);

        // A live event's first-seen is now: this is the moment it would have been
        // served. The REST ledger is shared, so a row already seen there keeps its
        // original clock rather than having it reset by arriving twice.
        const key = table + ':' + this['_frameRowId'](frame.text);
        if (!this.seen.has(key)) this.seen.set(key, Date.now());
        const verdict = mirrorFilterVerdict(filter, this.seen.get(key), Date.now());

        if (verdict === MIRROR_PASS) return this['_write'](socket, frame.bytes);
        if (verdict === MIRROR_DROP) { this.stats.framesDropped++; return; }

        this.stats.framesHeld++;
        const waitMs = Math.max(0, Number(filter.delayMs) - (Date.now() - this.seen.get(key)));
        const timer = setTimeout(() => {
            this['_timers'].delete(timer);
            // Re-checked on release: a withhold armed while this was in flight must
            // still suppress it, and a released filter must let it through.
            const now = this.filters.get(table);
            if (now && now.mode === MIRROR_WITHHOLD) { this.stats.framesDropped++; return; }
            this['_write'](socket, frame.bytes);
        }, waitMs);
        // Unref'd: a held frame must never keep the mocha process alive.
        if (timer.unref) timer.unref();
        this['_timers'].add(timer);
    }

    // One carrier's tally. Separate from `stats` because a leg asserts on the three
    // carriers by name, and a single total cannot tell "pinned the heartbeat only"
    // from "pinned all three".
    ['_tallyHeightPin'](carrier, out) {
        const tally = this.heightPinStats[carrier];
        if (!tally) return;
        tally.frames++;
        tally.pinned    += out.pinned;
        tally.unmatched += out.unmatched;
        if (out.absent) tally.absent++;
    }

    ['_frameRowId'](text) {
        try {
            const event = JSON.parse(text);
            const row = event && event.row;
            return String(row && row.id !== undefined ? row.id : text.length);
        } catch (internal) { return 'unparsed'; }
    }

    ['_write'](socket, bytes) {
        if (!socket.destroyed) { try { socket.write(bytes); } catch (internal) { /* client gone */ } }
    }

    async stop() {
        for (const t of this['_timers']) clearTimeout(t);
        this['_timers'].clear();
        this.dropSockets();
        if (this['_server']) {
            await new Promise((resolve) => this['_server'].close(resolve));
            this['_server'] = null;
        }
    }
}

// ---------------------------------------------------------------------------
// The venue
// ---------------------------------------------------------------------------

/**
 * WHICH TREE THE VENUE'S CHILDREN RUN, and why it is not a detail.
 *
 * The hub and indexer children are spawned from `<repoRoot>/xchain-hub/src/api.js`
 * and `<repoRoot>/xchain-indexer/src/api.js`, so `repoRoot` decides whose BYTES the
 * acceptance evidence is about. Defaulting to the checkout this file lives in is
 * what keeps a lane's evidence inside the lane: a peer measured the other outcome,
 * a mid-drive rewrite of `xchain-hub/src/db/index.js` in a shared tree leaving four
 * running venue children on different code than the leg believed it was testing.
 *
 * Precedence: an explicit `opts.repoRoot` (a leg that knows), then
 * `XCHAIN_VENUE_REPO_ROOT` (the lane that launched mocha), then this file's own
 * checkout. Explicit beats ambient, which is the ordinary rule, and UNSET is
 * byte-for-byte what this venue did before the override existed.
 *
 * `XCHAIN_HUB_PATH` is NOT this knob and never was: it is read by
 * `multiValidatorHubHelper` alone and redirects nothing here.
 *
 * An explicit root is CHECKED, because pointing at a tree with no children in it
 * fails today as a three-minute boot timeout that reads like a slow host.
 */
function resolveRepoRoot(optsRepoRoot, env) {
    const ownCheckout = path.resolve(__dirname, '../../..');
    const fromEnv = (env || {}).XCHAIN_VENUE_REPO_ROOT;
    const explicit = optsRepoRoot || (fromEnv ? String(fromEnv) : null);
    if (!explicit) return ownCheckout;
    const root = path.resolve(String(explicit));
    for (const child of [['xchain-hub', 'src', 'api.js'], ['xchain-indexer', 'src', 'api.js']]) {
        const p = path.join(root, ...child);
        if (!fs.existsSync(p)) {
            throw new Error('attestMirrorVenue: repoRoot ' + root + ' has no ' + child.join('/') +
                '; the venue spawns its children from there and would fail as a boot timeout' +
                (optsRepoRoot ? '' : ' (set through XCHAIN_VENUE_REPO_ROOT)'));
        }
    }
    return root;
}

/**
 * The code root each HUB child is spawned from, one entry per hub index.
 *
 * WHY PER HUB. `repoRoot` pins every child to one tree, which is what keeps a
 * lane's evidence inside the lane (B4). BF6's mixed-version assertion needs the
 * one thing that pin forbids: two hubs in ONE federation on DIFFERENT bytes (a v6
 * hub beside a v7 hub, an un-upgraded rules digest beside an upgraded one), so
 * that their co-signature ends in a clean refusal naming the mismatch. Indexers
 * are not part of that assertion and keep the venue's own `repoRoot`; nothing
 * here touches them.
 *
 * `perHub` is `{i: root}` or a sparse array; a hub with no entry runs from
 * `defaultRoot`, so every existing caller's hubs run exactly where they did.
 * Every explicit entry is CHECKED here, before any spawn, because a root with
 * no `xchain-hub/src/api.js` in it fails later as a boot timeout that reads like
 * a slow host. The root is resolved, never trusted as given: a relative path is a
 * different tree from a different cwd.
 *
 * @param {object|Array|null} perHub
 * @param {number} hubCount
 * @param {string} defaultRoot   the venue's resolved `repoRoot`
 * @returns {string[]}           length `hubCount`, absolute paths
 */
function resolveHubRepoRoots(perHub, hubCount, defaultRoot) {
    const out = [];
    for (let i = 0; i < hubCount; i++) out.push(defaultRoot);
    if (perHub === null || perHub === undefined) return out;
    if (typeof perHub !== 'object') {
        throw new Error('attestMirrorVenue: hubRepoRoots must be {index: root} or an array, got ' + typeof perHub);
    }
    for (const key of Object.keys(perHub)) {
        const i = Number(key);
        if (!Number.isInteger(i) || i < 0 || i >= hubCount) {
            throw new Error('attestMirrorVenue: hubRepoRoots names hub ' + key + ' but the venue has ' + hubCount + ' hubs');
        }
        if (perHub[key] === null || perHub[key] === undefined) continue;
        const root = path.resolve(String(perHub[key]));
        const entry = path.join(root, 'xchain-hub', 'src', 'api.js');
        if (!fs.existsSync(entry)) {
            throw new Error('attestMirrorVenue: hubRepoRoots[' + i + '] ' + root + ' has no xchain-hub/src/api.js; ' +
                'hub ' + i + ' would be spawned from there and fail as a boot timeout');
        }
        out[i] = root;
    }
    return out;
}

// `coinCode` takes a coin NAME and slices anything else to three letters, so a code
// handed in comes back truncated (`DOGE` reads `DOG`). The two second-coin helpers
// accept either spelling, because a leg holds the code (from a chain rail) as often
// as the name (from a venue).
function chainCodeOf(coinOrCode) {
    const raw = String(coinOrCode || '');
    const upper = raw.toUpperCase();
    for (const name of Object.keys(COIN_CODE_MAP)) {
        if (COIN_CODE_MAP[name] === upper) return upper;
    }
    return coinCode(raw);
}

/**
 * The option set for a SECOND coin's indexers against a started venue's federation:
 * the attach-mode shape AT5 defines for DOGE, pinned here so BF8 (family
 * section 7, R6 (a)) and any later non-BTC leg cannot forget a half of it.
 *
 * The three halves, and the failure each one prevents: `attachHubs` plus the owner's
 * `hubDb`, or the new venue starts a disposable database the shared hubs know nothing
 * about; `useEnvDecoderCredential: false`, or the harness `.env`'s Bitcoin credential is
 * presented to the other coin's decoder database and refused (AT5, 2026-09-05); the
 * owner's `repoRoot`, so the second coin's indexer runs the same bytes the evidence
 * names (B4) rather than whatever tree the leg happens to live in. No new credential
 * store: the second coin's decoder credential resolves through the same hub config
 * oracle and per-coin sidecar every venue uses (resolveDecoderCredential).
 *
 * Refuses an owner that has not started (no hubs to attach to) and a coin equal to the
 * owner's (two venues on one coin is not a second-coin venue). Pure: nothing is spawned.
 *
 * @param {AttestMirrorVenue} owner   a STARTED venue whose hubs the new indexers follow
 * @param {object} opts               `{coin (required), indexerCount?, label?, venue?}`;
 *                                    `venue` is merged first, the pinned halves win
 * @returns {object}                  constructor options for the attached venue
 */
function attachedCoinVenueOpts(owner, opts) {
    const o = opts || {};
    if (!owner || !Array.isArray(owner.hubs) || owner.hubs.length === 0) {
        throw new Error('attestMirrorVenue: attachedCoinVenueOpts needs a STARTED owner venue with hubs to attach to');
    }
    if (!owner.hubDb) {
        throw new Error('attestMirrorVenue: attachedCoinVenueOpts: the owner venue has no hubDb to share');
    }
    const coin = String(o.coin || '');
    if (!coin) throw new Error('attestMirrorVenue: attachedCoinVenueOpts needs the second coin');
    if (chainCodeOf(coin) === chainCodeOf(owner.coin)) {
        throw new Error('attestMirrorVenue: attachedCoinVenueOpts: ' + coin + ' is the owner venue\'s own coin; ' +
            'a second-coin venue indexes a DIFFERENT chain against the same hubs');
    }
    return Object.assign({}, o.venue || {}, {
        label:        o.label || (owner.label + chainCodeOf(coin).toLowerCase()),
        coin:         coin,
        network:      owner.network,
        attachHubs:   owner.hubs,
        hubDb:        owner.hubDb,
        indexerCount: o.indexerCount || 1,
        useEnvDecoderCredential: false,
        repoRoot:     owner.repoRoot,
        chainResponseActivation: owner.chainResponseActivation,
        regtestGates: owner.regtestGates
    });
}

/**
 * The hub environment that lets the federation stamp a SECOND chain's admission
 * heights: `<CODE>_INDEXER_API_URL`, which is the first store the hub's per-coin
 * `resolveIndexerUrl(coin)` reads before its configs table (xchain-hub
 * src/hub/indexer_urls.js). The venue gives its hubs only `BTC_INDEXER_API_URL`, so
 * without this a hub answers "no LTC indexer URL configured" to every admission-tip
 * read, publishes no `heights[table].LTC`, and an armed LTC indexer defers every
 * height-keyed member forever (fail-closed by absence, family section 5.2 F19).
 * Passed through `opts.hubExtraEnv` of the OWNER venue before it starts.
 *
 * @param {string} coin           coin name or code of the second chain
 * @param {string} indexerApiUrl  that chain's indexer JSON-RPC URL (the standing one)
 * @returns {object}              one env key
 */
function secondCoinHubEnv(coin, indexerApiUrl) {
    const code = chainCodeOf(coin);
    const url = String(indexerApiUrl || '');
    if (!/^https?:\/\/\S+$/.test(url)) {
        throw new Error('attestMirrorVenue: secondCoinHubEnv needs an http(s) indexer URL for ' + code + ', got ' + JSON.stringify(indexerApiUrl));
    }
    return { [code + '_INDEXER_API_URL']: url };
}

/**
 * The extra environment for indexer `i`, or null when nothing is overlaid.
 *
 * WHY PER INDEX. Everything else `buildIndexerEnv` takes is venue-wide (coin,
 * network, the three databases, the decoder, the node, the tracker, the fee
 * destination) and until now the grace table was the ONLY `[i]`-indexed term. That
 * is enough to single out a barrier but not enough to single out a node: a leg that
 * needs indexer 0 running one rule and indexer 1 running another - the rolling
 * deploy a flag day exists to survive - has no seam at all without this.
 *
 * Applied LAST, through `buildIndexerEnv`'s `extraEnv`, so an overlay can override
 * a venue-wide key deliberately; merged first it could only add keys nothing else
 * sets, which is the wrong half of the job.
 *
 * Null rather than `{}` when unset, so an unset venue passes `buildIndexerEnv`
 * exactly what it passed before this existed.
 */
function indexerEnvOverlay(perIndex, i) {
    if (!perIndex || typeof perIndex !== 'object') return null;
    const overlay = perIndex[i];
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return null;
    const keys = Object.keys(overlay);
    if (keys.length === 0) return null;
    const out = {};
    // Stringified here rather than at the spawn: a number or a boolean in a spawn env
    // throws from child_process, and a leg that wrote `{X: 0}` should get `'0'` rather
    // than a crash two minutes into a boot.
    for (const k of keys) out[k] = String(overlay[k]);
    return out;
}

/**
 * The ONE `extraEnv` a venue indexer spawn gets: the venue-wide overlay (a bridge
 * drive's origin-chain endpoint, for instance) with the per-index overlay layered over
 * it, so a leg can still override a venue-wide key deliberately.
 *
 * Two `extraEnv` keys in one spawn spec silently kept only the second, which dropped the
 * venue-wide overlay whenever no per-index one was given: the DOGE venue indexer then
 * had no `BTC_INDEXER_URL`, every in leg deferred under `bridge_proof_barrier`, and the
 * drive stalled at the first transfer's block with nothing saying "misconfigured".
 *
 * Null when neither side contributes, so an unset venue passes `buildIndexerEnv` exactly
 * what it always did.
 *
 * @param {object|null} venueWide  `opts.indexerExtraEnv`
 * @param {object|null} perIndex   `indexerEnvOverlay(this.indexerEnv, i)`
 * @returns {object|null}
 */
function mergeIndexerExtraEnv(venueWide, perIndex) {
    const a = venueWide && typeof venueWide === 'object' && !Array.isArray(venueWide) ? venueWide : null;
    const b = perIndex  && typeof perIndex  === 'object' && !Array.isArray(perIndex)  ? perIndex  : null;
    if (!a && !b) return null;
    const out = {};
    if (a) for (const k of Object.keys(a)) out[k] = String(a[k]);
    if (b) for (const k of Object.keys(b)) out[k] = String(b[k]);
    return Object.keys(out).length ? out : null;
}

/**
 * The ONE `extraEnv` hub `i` is spawned with: the venue-wide `hubExtraEnv`, with hub `i`'s
 * entry in the per-index `hubEnv` layered over it.
 *
 * WHY PER HUB. A validator node runs its hub beside its own indexers, so each hub's engines
 * read the indexer that follows THAT hub, and a retraction is co-signed only by a hub whose
 * own indexer pushed the reorg (xchain-hub src/consensus/retraction.js). A venue that hands
 * every hub the same indexer URL cannot model either fact.
 *
 * Returns `venueWide` itself, untouched, when hub `i` has no overlay, so a venue that never
 * sets `hubEnv` spawns every hub with exactly the object it always did.
 *
 * @param {object|null} venueWide  `opts.hubExtraEnv`
 * @param {object|null} perIndex   `opts.hubEnv`, `{i: {KEY: value}}`
 * @param {number} i
 * @returns {object|null}
 */
function hubExtraEnvFor(venueWide, perIndex, i) {
    const overlay = indexerEnvOverlay(perIndex, i);
    return overlay ? mergeIndexerExtraEnv(venueWide, overlay) : venueWide;
}

// The ATTEST chain-response gate every venue hub and indexer reads (xchain-indexer
// src/protocol_changes/shared_rows.js REGTEST_ARMING). Regtest commits it at 0, so every
// venue request would bind from an on-chain ATTEST v7; these drills prove the mirror path,
// which stays active on mainnet while testnet leaves it behind at 166300.
const CHAIN_RESPONSE_ENV = 'XC_ATTEST_CHAIN_RESPONSE_REGTEST_ACTIVATION';
// A height no regtest chain reaches. Only digits move a row committed at 0: unset, off and
// armed all leave it at 0, so the venue refuses anything but a height or null.
const MIRROR_ERA_CHAIN_RESPONSE_HEIGHT = '9999999999';

/**
 * Other regtest gates a drill arms on every hub and indexer child: `{ENV: height}`, checked
 * and stringified, or null when none is named. A value the readers refuse would leave a gate
 * unarmed without a word, so only a block height passes. The chain-response gate keeps its
 * own option, because its default is not "unset".
 *
 * @param {object|null|undefined} raw  `opts.regtestGates`
 * @returns {object|null}
 */
function resolveRegtestGates(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('attestMirrorVenue: regtestGates must be {ENV: height}, got ' + JSON.stringify(raw));
    }
    const out = {};
    for (const name of Object.keys(raw)) {
        const height = String(raw[name]).trim();
        if (name === CHAIN_RESPONSE_ENV) {
            throw new Error('attestMirrorVenue: ' + name + ' is set through chainResponseActivation');
        }
        if (!/^XC_[A-Z0-9_]+$/.test(name) || !/^\d+$/.test(height)) {
            throw new Error('attestMirrorVenue: regtestGates ' + name + '=' + JSON.stringify(raw[name]) +
                ' is not a gate variable with a block height');
        }
        out[name] = height;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * The venue's chain-response height, checked: the mirror-era default when unset, null to
 * leave the committed 0 (a chain-era drill), else a non-negative integer height.
 *
 * @param {string|number|null|undefined} raw  `opts.chainResponseActivation`
 * @returns {string|null}
 */
function resolveChainResponseActivation(raw) {
    if (raw === undefined) return MIRROR_ERA_CHAIN_RESPONSE_HEIGHT;
    if (raw === null) return null;
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) {
        throw new Error('attestMirrorVenue: chainResponseActivation must be a block height or null, got ' +
            JSON.stringify(raw) + '. ' + CHAIN_RESPONSE_ENV + ' is committed at 0 on regtest, so "off" or ' +
            '"armed" would leave every request chain era rather than on the mirror path.');
    }
    return s;
}

/**
 * The `extraEnv` a venue child is spawned with, the chain-response height layered UNDER it.
 *
 * One call site per child kind (hub and indexer) reads the same venue field, so the hubs
 * that decide a request's era and the indexers that apply its response always agree, and a
 * drill's own overlay still wins. Null height returns `extra` untouched.
 *
 * @param {string|null} height   `resolveChainResponseActivation`'s answer
 * @param {object|null} extra    the child's extraEnv
 * @returns {object|null}
 */
function withChainResponseEnv(height, extra) {
    if (height === null || height === undefined) return extra;
    return Object.assign({ [CHAIN_RESPONSE_ENV]: String(height) }, extra || {});
}

class AttestMirrorVenue {

    /**
     * @param opts.label            short name used in database names and log lines
     * @param opts.hubCount         hubs to stand up (default 5)
     * @param opts.indexerCount     indexers to stand up (default 2, one per distinct hub)
     * @param opts.identities       pre-staked `[{pubkeyHex, privkeyHex}]`; REQUIRED for a
     *                              real drill, because a responsible set is resolved from
     *                              BTC stake and the venue does not stake. Absent, fresh
     *                              keypairs are generated and no request will ever select
     *                              these hubs.
     * @param opts.coin/network     the chain the indexers index (default bitcoin/regtest)
     * @param opts.basePort         port probe base; unset, the runner's per-slot base from
     *                              the environment, else 41000 (see resolveVenueBasePort)
     * @param opts.hubDb            an already-started disposableHubDb handle to share
     * @param opts.repoRoot         monorepo root the hub and indexer children are spawned
     *                              from; defaults to XCHAIN_VENUE_REPO_ROOT, else the
     *                              checkout this file is in. See resolveRepoRoot.
     * @param opts.hubRepoRoots     `{1: '/other/root'}`, a per-HUB code root; hubs with no
     *                              entry run from `repoRoot`, indexers always do. Checked
     *                              at construction. See resolveHubRepoRoots.
     * @param opts.indexerEnv       `{0: {KEY: 'value'}}`, a per-INDEX env overlay applied
     *                              last; the only seam that can run two indexers on one
     *                              venue under different rules. See indexerEnvOverlay.
     * @param opts.chainOnlyIndexers indexer numbers that read their followed hub database
     *                              directly with mirror sync disabled. Default: none.
     * @param opts.keylessHubs     hub numbers booted with no signing key. Default: none.
     * @param opts.beforeIndexers   async (venue) hook run once the hubs are up and before any
     *                              indexer is spawned.
     * @param opts.forwardS         ATTEST_RESPONSE_FORWARD_S_OVERRIDE (default 5)
     * @param opts.batchWindowS     ATTEST_BATCH_WINDOW_S_OVERRIDE (default 30)
     * @param opts.graces           { attestResponse, price, oracle } seconds, default 0 each
     * @param opts.regtestGates     `{XC_..._REGTEST_ACTIVATION: height}`, further gates armed on
     *                              every hub and indexer child. See resolveRegtestGates.
     * @param opts.inboundOnlyHubs  hub indexes given NO seed nodes, so every connection they
     *                              hold is inbound through their proxy and a gossip delay on
     *                              them is total. See P2pDelayProxy.
     */
    constructor(opts) {
        opts = opts || {};
        this.label        = String(opts.label || 'attestmirror').replace(/[^A-Za-z0-9]/g, '');
        this.hubCount     = opts.hubCount     || DEFAULT_HUB_COUNT;
        this.indexerCount = opts.indexerCount || DEFAULT_INDEXER_COUNT;
        this.chainOnlyIndexers = resolveChainOnlyIndexers(opts.chainOnlyIndexers, this.indexerCount);
        // Hub numbers booted with no signing key, and an async hook run after the hubs are up
        // and before any indexer is spawned.
        this.keylessHubs = new Set(opts.keylessHubs || []);
        this.beforeIndexers = typeof opts.beforeIndexers === 'function' ? opts.beforeIndexers : null;
        this.coin         = opts.coin    || 'bitcoin';
        // ATTACH MODE: `attachHubs` is another venue's `hubs` array. This venue then
        // spawns NO hubs and touches none at stop; it only spawns indexers (for ITS
        // coin) that follow those hubs, sharing the owner's `hubDb`. Built for AT5: a
        // DOGE indexer that mirrors the venue federation is the only reader that can
        // hold the capability snapshots the venue hubs write at a batch anchor, and
        // the standing DOGE indexer follows the standing hub, which never sees them
        // (2026-09-05). Pass `hubDb` from the owner too, or this venue would start a
        // disposable one that the attached hubs know nothing about.
        this.attachHubs   = Array.isArray(opts.attachHubs) && opts.attachHubs.length > 0 ? opts.attachHubs : null;
        // Whether the harness environment's DECODER_DB_* apply to THIS venue's coin
        // (see resolveDecoderCredential). Default true, because the common venue is
        // the coin the harness .env describes; a venue for another coin passes false.
        this.useEnvDecoderCredential = opts.useEnvDecoderCredential !== false;
        // Which store the decoder credential came from, and whether the oracle
        // answered at its credential tier or served the redaction sentinel. Both
        // are store NAMES, never values: a venue that fails to authenticate needs
        // to know which store to reconcile, and nothing more.
        this.decoderCredentialSource = null;
        this.configSecretsRedacted   = null;
        if (this.attachHubs) this.hubCount = this.attachHubs.length;
        this.network      = opts.network || 'regtest';
        // Named base first, else the runner's per-slot window, else the historical
        // 41000. See resolveVenueBasePort for why the environment is read here and
        // not at the legs.
        this.basePort     = resolveVenueBasePort(opts.basePort, process.env);
        this.repoRoot     = resolveRepoRoot(opts.repoRoot, process.env);
        // `{1: '/path/to/other/root'}`: the per-HUB code root, resolved and checked here
        // so a bad root refuses at construction rather than as a boot timeout. Every
        // hub without an entry runs from `repoRoot`; indexers always do. See
        // resolveHubRepoRoots for why one federation may need two trees (BF6).
        this.hubRepoRoots = resolveHubRepoRoots(opts.hubRepoRoots, this.hubCount, this.repoRoot);
        this.forwardS     = opts.forwardS     === undefined ? DEFAULT_FORWARD_S     : opts.forwardS;
        this.batchWindowS = opts.batchWindowS === undefined ? DEFAULT_BATCH_WINDOW_S : opts.batchWindowS;
        // Every barrier at zero by default, not the three that were once listed by hand.
        this.graces       = Object.assign(
            MIRROR_BARRIERS.reduce((acc, b) => { acc[b] = DEFAULT_GRACE_S; return acc; }, {}),
            opts.graces || {});
        this.inboundOnlyHubs = new Set(opts.inboundOnlyHubs || []);
        // `{0: {attestResponse: 120}}`: a per-indexer overlay on `graces`. See the
        // comment at the buildIndexerEnv call site for why the grace is the only term
        // that can single out one barrier.
        this.indexerGraces   = opts.indexerGraces || {};
        // `{0: {XCHAIN_MIRROR_ADMISSION_HEIGHT_REGTEST: '0'}}`: a per-INDEX environment
        // overlay, applied last. See indexerEnvOverlay for why the grace table was not
        // enough and why the merge order is the whole point.
        this.indexerEnv      = opts.indexerEnv || {};
        // Extra environment for every hub child, applied last. The seam exists for the
        // attestation BATCH publisher, which needs a signer module, a DOGE encoder and
        // a funded DOGE address that only a drill can supply; see the buildHubEnv call.
        this.hubExtraEnv     = opts.hubExtraEnv || null;
        // `{0: {BTC_INDEXER_URL: url}}`: a per-INDEX hub overlay, applied over
        // `hubExtraEnv`. It exists so each hub can read its OWN indexer, the way a
        // validator node wires its hub to its co-located indexers; empty for every
        // caller that does not set it, so their hub environments are unchanged.
        this.hubEnv          = opts.hubEnv || {};
        // The same seam for every INDEXER child, and it exists for the bridge rail: the
        // destination indexer's D2 escrow-proof client resolves the ORIGIN chain's
        // endpoint from `<COIN>_INDEXER_URL` in its own environment, which no venue
        // indexer can be told about any other way (a child's environment is built from
        // scratch here, never inherited). Null for every existing caller, so their
        // children's environments are byte-identical to what they were.
        this.indexerExtraEnv = opts.indexerExtraEnv || null;
        // The ATTEST chain-response gate height every hub and indexer child gets, mirror era by
        // default (see withChainResponseEnv); null leaves the committed regtest 0.
        this.chainResponseActivation = resolveChainResponseActivation(opts.chainResponseActivation);
        // Further regtest gates, one map for the whole venue so its hubs and indexers cannot
        // disagree on a height; an explicit overlay still wins. See resolveRegtestGates.
        this.regtestGates = resolveRegtestGates(opts.regtestGates);
        // Lower-only knobs; a caller raising the round timeout must raise the
        // request-seen window with it, so the venue refuses that below.
        this.attestationPollMs = opts.attestationPollMs === undefined
            ? DEFAULT_ATTESTATION_POLL_MS : opts.attestationPollMs;
        this.attestationRoundTimeoutMs = opts.attestationRoundTimeoutMs === undefined
            ? DEFAULT_ATTESTATION_ROUND_TIMEOUT_MS : opts.attestationRoundTimeoutMs;
        if (Number(this.attestationRoundTimeoutMs) > 120000) {
            throw new Error('attestMirrorVenue: refusing ATTESTATION_ROUND_TIMEOUT_MS=' +
                this.attestationRoundTimeoutMs + '. The round engine and the consensus engine read ' +
                'the same value and the request-seen window is sized to sit OUTSIDE a live round, so ' +
                'RAISING it nests a seen window inside a still-pending round, re-opens the request and ' +
                'pays a provider twice for one fetch. Lower it freely; to raise it, raise the seen ' +
                'window with it deliberately.');
        }
        // A drill that reaches the llm provider says so, and the venue then refuses to
        // boot on a box that cannot serve one. HUB_CLAUDE_CONFIG_DIR only, never the
        // interactive CLAUDE_CONFIG_DIR.
        this.needsLlm        = !!opts.needsLlm;
        this.claudeConfigDir = opts.claudeConfigDir || process.env.HUB_CLAUDE_CONFIG_DIR || null;
        this.presetIdentities = opts.identities || null;
        // Opt out of the reusable indexer databases; see the naming site for why
        // nothing should want this without saying so.
        this.freshIndexers   = opts.freshIndexers === true;
        // REPLAY THE CHAIN INSTEAD OF COPYING THE STANDING NODE'S LEDGER, and it is a
        // different request from `freshIndexers`: that one asks for a fresh DATABASE and
        // then seeds it from the standing node all the same, so the ledger it produces is
        // the standing node's ledger either way. This one asks for a different LEDGER:
        // the venue indexer builds its own by parsing every block under the code in this
        // tree, which is the only way to observe a rule that came in AFTER the standing
        // node parsed its history grading the actions that predate it.
        //
        // The bridge rail is why it exists (spec xchain-bridge.md, dq 5, ruled (a)
        // 2026-09-12). DOGE regtest carries an XCHAIN token row from a pre-D62 `mintGas`
        // self-seed, a broadcast ISSUE the shipped rules now refuse unconditionally off
        // BTC. A clone inherits that row and AT1's stated precondition (no XCHAIN row on
        // the destination ledger) cannot be asserted; a replay refuses the historical
        // ISSUE and holds no row, which is the ledger AT1 describes.
        //
        // IT IS EXPENSIVE AND IT RE-GRADES, which is why it is opt-in and named. Every
        // block is parsed again (DOGE regtest was 10648 blocks on 2026-09-12), and every
        // action downstream of the refused one is graded under today's rules rather than
        // the rules that were live when it was first parsed. Both effects are confined to
        // this venue's disposable database; no standing container and no standing database
        // is touched either way.
        this.replayChain     = opts.replayChain === true;
        // Seed THIS venue's own COIN/USD pair into the hub databases it borrowed; see
        // the attach branch in start() for the barrier this unblocks and why it is not
        // the default. Meaningless without `attachHubs`, since a venue that owns its
        // hubs already seeds them.
        this.seedAttachedHubPrices = opts.seedAttachedHubPrices === true;
        this.oracleEpochStart = opts.oracleEpochStart || (Date.now() - 60_000);
        this.btcIndexerApiUrl = opts.btcIndexerApiUrl || null;

        // Why the venue could not be built, when it could not be. Non-null means
        // the caller should SKIP: a venue that never booted proves nothing.
        this.unavailable = null;

        this.hubDb      = opts.hubDb || null;
        this['_ownsHubDb'] = false;

        this.hubs     = [];   // [{index, apiUrl, apiPort, p2pPort, proxyPort, p2pAddr, pubkey, dbName, proc, proxy}]
        this.indexers = [];   // [{index, apiUrl, apiPort, followsHub, hubPubkey, indexerDbName, mirrorDbName, proc}]

        this['_conn']  = null;   // to the disposable MariaDB (every venue database)
        this['_cwd']   = null;   // neutral working directory for the children
        this['_logs']  = {};     // per-child stdout/stderr tail
        this['_live']  = null;   // resolved standing-stack endpoints
        this['_identities'] = [];
        this['_capabilityConfigPath'] = null;
        this['_minStakes'] = null;
    }

    // ---- bring-up -------------------------------------------------------

    /**
     * Build the venue. Returns true when it is usable, false with `unavailable`
     * set when a dependency this helper does not own is missing.
     */
    async start() {
        // BEFORE anything is spawned or provisioned. A knob combination that makes the
        // batch drill intermittently red must stop the run here, where the message names
        // the two values, and not thirty minutes later as a flaky assertion.
        assertTimingInvariants(this.forwardS, this.batchWindowS, resolveWindowKeying());

        // Same posture, for the other thing a drill can declare. The PATH probed is the
        // one the CHILDREN will inherit, not an interactive one, because that is the only
        // PATH that decides whether a hub can reach the provider.
        // Judged over the env the children will actually get, the merge buildHubEnv performs.
        if (this.needsLlm) {
            assertLlmAvailable(
                {
                    claudeConfigDir: this.claudeConfigDir,
                    pathEnv: process.env.PATH,
                    hubEnv: hubCredentialEnv(this.claudeConfigDir, this.hubExtraEnv)
                },
                llmProbes());
        }

        this['_live'] = await this['_resolveStandingStack']();
        if (!this['_live']) return false;

        if (!this.hubDb) {
            this.hubDb = await startDisposableHubDb();
            this['_ownsHubDb'] = true;
            if (!this.hubDb) { this.unavailable = 'no env hub DB and Docker unavailable'; return false; }
        }

        this['_identities'] = [];
        for (let i = 0; i < (this.attachHubs ? 0 : this.hubCount); i++) {
            if (this.presetIdentities) {
                if (!this.presetIdentities[i]) {
                    throw new Error('attestMirrorVenue: identities provided (' + this.presetIdentities.length +
                        ') < hubCount (' + this.hubCount + ')');
                }
                this['_identities'].push({
                    pubkeyHex:  this.presetIdentities[i].pubkeyHex,
                    privkeyHex: this.presetIdentities[i].privkeyHex
                });
            } else {
                this['_identities'].push(ValidatorIdentity.generate());
            }
        }

        const stamp = process.pid + '_' + Date.now().toString(36);
        this['_dbStamp'] = stamp;

        this['_conn'] = await mariadb.createConnection({
            host: this.hubDb.host, port: parseInt(this.hubDb.port, 10),
            user: this.hubDb.user, password: this.hubDb.pass, connectTimeout: 10_000
        });

        // A neutral working directory. Both `src/api.js` files call
        // dotenv.config(), which reads `<cwd>/.env`; run from the checkout, a
        // child would silently inherit the standing stack's settings for every
        // variable this venue does not set.
        this['_cwd'] = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-attestmirror-' + this.label + '-'));
        this['_capabilityConfigPath'] = this['_writeCapabilityConfig']();

        // ONE PROBE, TWO CONSUMERS, and it has to be one probe.
        //
        // The venue needs `portCount()` ports for its children plus one mirror proxy per
        // indexer. A SECOND independent `pickFreePorts` call for the proxies looks
        // equivalent and is not: the first call's ports are only PLANNED at that moment,
        // nothing is bound yet, so the second probe finds them free and hands back the
        // very ports the indexers are about to use. Measured exactly that way on the
        // first boot of this lever, where the two proxies took 61015 and 61016, which
        // `planPorts` had already assigned to the two indexer APIs; the indexers then had
        // no API to serve and every `/status` read answered with a hub's JSON-RPC error
        // instead of a height, which reads as a venue that will not come up rather than
        // as a port collision. So the pool is probed once and sliced: the head is exactly
        // what `planPorts` expects, and the tail is the proxies'.
        const planned = portCount(this.hubCount, this.indexerCount);
        const pool = await pickFreePorts(planned + this.indexerCount, this.basePort);
        const ports = planPorts(pool.slice(0, planned), this.hubCount, this.indexerCount);
        this['_mirrorProxyPorts'] = pool.slice(planned);
        const followed = assignFollowedHubs(this.hubCount, this.indexerCount);

        if (this.attachHubs) {
            // Borrowed, not owned: the records carry the apiPort, apiUrl, index and
            // pubkey the indexer plumbing reads; procs and proxies stay the owner's.
            this.hubs = this.attachHubs.slice();
            // AND THE BORROWED HUBS WERE SEEDED FOR THE OWNER'S COIN, NOT THIS ONE.
            // `_seedHubPrices` runs inside `_startHubs`, so an attached venue on a
            // DIFFERENT coin inherits hub databases holding the owner's COIN/USD and no
            // row at all for its own. Its mirror then carries only whatever the venue
            // oracle published for that pair, and `waitForVenuePrices` judges every
            // COIN/USD against one BTC-sized canonical: a real DOGE price of about 0.085
            // is outside that band by six orders of magnitude, so the barrier waits out
            // its whole budget and fails as "the venue hubs never published a usable
            // oracle price" when the real fact is that nobody seeded this coin's pair.
            // Measured on the bridge rail 2026-09-12, where the DOGE venue attached to
            // the four BTC venue hubs.
            //
            // OPT-IN rather than automatic, because seeding a pair moves the fee every
            // priced action on that chain computes, and an existing attach-mode drill
            // that is passing against the live price must keep getting exactly that.
            if (this.seedAttachedHubPrices) await this['_seedHubPrices']();
        } else {
            await this['_startHubs'](ports, stamp);
        }
        if (this.beforeIndexers) await this.beforeIndexers(this);
        await this['_startIndexers'](ports, followed, stamp);
        return true;
    }

    async ['_startHubs'](ports, stamp) {
        // One feed key for the whole mesh, because a hub's peer catch-up presents its
        // own key to every peer (see buildHubEnv). Random per venue and held only on
        // the hub records and in the children's environment, never logged.
        const feedKey = crypto.randomBytes(24).toString('hex');
        // Proxies first: a hub whose seed list names a proxy that is not
        // listening yet spends its whole reconnect backoff catching up.
        for (let i = 0; i < this.hubCount; i++) {
            const proxy = new P2pDelayProxy(ports.p2pProxy[i], ports.p2p[i], this.label + '-hub' + i);
            await proxy.start();
            this.hubs.push({
                index:     i,
                apiPort:   ports.hubApi[i],
                apiUrl:    'http://127.0.0.1:' + ports.hubApi[i],
                p2pPort:   ports.p2p[i],
                proxyPort: ports.p2pProxy[i],
                p2pAddr:   '127.0.0.1:' + ports.p2pProxy[i],
                pubkey:    this['_identities'][i].pubkeyHex,
                dbName:    DB_PREFIX + this.label + '_' + stamp + '_Hub' + i,
                proxy:     proxy,
                proc:      null,
                connector: null,
                frozen:    false
            });
            // Non-enumerable, so no dump or inspect of a hub record can print it.
            Object.defineProperty(this.hubs[this.hubs.length - 1], 'feedKey', { value: feedKey, enumerable: false });
        }

        // Sequential, so log lines interleave cleanly and the hubs' schema
        // bootstraps do not race each other on one MariaDB.
        for (let i = 0; i < this.hubCount; i++) await this['_spawnHub'](i);
        await this['_seedHubPrices']();
    }

    async ['_spawnHub'](i) {
        const hub = this.hubs[i];
        const seeds = this.inboundOnlyHubs.has(i)
            ? []
            : this.hubs.filter((h) => h.index !== i).map((h) => h.p2pAddr);
        const env = buildHubEnv({
            db:        { host: this.hubDb.host, port: this.hubDb.port, user: this.hubDb.user, pass: this.hubDb.pass },
            claudeConfigDir: this.claudeConfigDir,
            dbName:    hub.dbName,
            apiPort:   hub.apiPort,
            p2pPort:   hub.p2pPort,
            proxyPort: hub.proxyPort,
            seedNodes: seeds,
            privkeyHex: this['_identities'][i].privkeyHex,
            keyless:   this.keylessHubs.has(i),
            network:   this.network,
            hubCount:  this.hubCount,
            oracleEpochStart: this.oracleEpochStart,
            btcIndexerApiUrl: this['_live'].btcOracle.url,
            btcIndexerApiKey: this['_live'].btcOracle.apiKey,
            feedApiKey:   hub.feedKey,
            capabilityConfigPath: this['_capabilityConfigPath'],
            forwardS:     this.forwardS,
            batchWindowS: this.batchWindowS,
            attestationPollMs:          this.attestationPollMs,
            attestationRoundTimeoutMs:  this.attestationRoundTimeoutMs,
            // Explicit extra hub environment, for the one subsystem this venue does not
            // configure: the attestation BATCH publisher. It is constructed and started
            // on every real hub boot and regtest is armed at 0, so those hubs are already
            // closing windows, but they can publish nothing without a signer module, a
            // DOGE encoder URL and a funded DOGE address. Wiring those means funding a
            // wallet on another chain, which is a drill's business rather than a venue's,
            // so the venue offers the seam and AT5 fills it or skips saying what is
            // missing. Applied LAST, so a drill can override anything above deliberately.
            // The per-index overlay (see `hubEnv`) layers over the venue-wide one only when
            // this hub has one, so an unset venue passes exactly the object it always did.
            extraEnv: withChainResponseEnv(this.chainResponseActivation,
                mergeIndexerExtraEnv(this.regtestGates, hubExtraEnvFor(this.hubExtraEnv, this.hubEnv, i))),
            path: process.env.PATH,
            home: process.env.HOME
        });
        hub.proc = this['_spawn']('hub' + i, path.join(this.hubRepoRoot(i), 'xchain-hub', 'src', 'api.js'), [], env);

        const connector = new XChainHubConnector(['http://127.0.0.1:' + hub.apiPort]);
        const up = await waitForChildBoot(hub.proc, async () => {
            try { return { ok: await connector.ping() }; } catch (internal) { return { ok: false }; }
        }, { intervalMs: 500 });
        if (!up.ok) {
            throw new Error('attestMirrorVenue[' + this.label + ']: hub ' + i + ' did not answer on 127.0.0.1:' +
                hub.apiPort + ' within ' + up.waitedMs + 'ms' + (up.dead ? ' (the process exited)' : '') +
                '.\n' + this['_tail']('hub' + i));
        }
        hub.connector = connector;

        // Mutual validator registration. Each hub keeps its own `validators`
        // table, consulted by PeerManager for signature verification and by
        // consensus for leader rotation; without it every signed peer message is
        // dropped as "Invalid signature". Production bootstraps this over
        // `registervalidator`, so the venue calls the same JSON-RPC rather than
        // reaching into a database. Every hub already up is told about this one
        // and vice versa, which keeps the mesh complete as it grows.
        for (const other of this.hubs) {
            if (!other.connector) continue;
            await this['_registerValidator'](other, hub);
            if (other.index !== hub.index) await this['_registerValidator'](hub, other);
        }
    }

    // The JSON-RPC surface directly rather than through XChainHubConnector: the
    // connector attaches the STANDING stack's HUB_API_KEY from the ambient
    // environment, and these hubs are keyless.
    async ['_registerValidator'](onHub, forHub) {
        try {
            await axios.post(onHub.apiUrl, {
                jsonrpc: '2.0', id: 1, method: 'registervalidator',
                params: { signing_pubkey: forHub.pubkey, addr: forHub.p2pAddr }
            }, { timeout: 10_000 });
        } catch (e) {
            console.warn('attestMirrorVenue[' + this.label + ']: registervalidator ' +
                forHub.index + ' on hub ' + onHub.index + ' failed: ' + (e && e.message));
        }
    }

    async ['_startIndexers'](ports, followed, stamp) {
        // One mirror proxy per indexer, in front of the hub that indexer follows, on
        // the tail of the single port pool `start()` probed. See the comment there for
        // why these cannot come from a probe of their own.
        const proxyPorts = this['_mirrorProxyPorts'];
        if (!Array.isArray(proxyPorts) || proxyPorts.length < this.indexerCount) {
            throw new Error('attestMirrorVenue: the mirror proxy ports were not reserved from the ' +
                'venue port pool; start() must slice them off the single probe');
        }

        for (let i = 0; i < this.indexerCount; i++) {
            const hub = this.hubs[followed[i]];
            const mirrorDbName = dbName(DB_PREFIX + this.label +
                (this.freshIndexers ? '_' + stamp : '') + '_Mirror' + i);
            const hubDbPlan = indexerHubDbPlan(
                hub.dbName, mirrorDbName, this.chainOnlyIndexers.has(i));
            const mirrorProxy = new HubDbMirrorProxy(proxyPorts[i], hub.apiPort,
                this.label + '-mirror' + i);
            await mirrorProxy.start();
            this.indexers.push({
                index:  i,
                apiPort: ports.indexerApi[i],
                apiUrl:  'http://127.0.0.1:' + ports.indexerApi[i],
                followsHub: hub.index,
                // THE INDEXER READS ITS MIRROR THROUGH THE PROXY, always: the snapshot
                // route and the subscribe socket both derive from this one value, so this
                // is what puts the per-table lever on this edge. With no filter armed it
                // is a transparent relay. `hub.apiUrl` stays available on the hub record
                // for a drill that wants to ask the HUB what it holds, which is how a
                // withhold is told apart from a hub that never got the row.
                hubApiUrl:  mirrorProxy.url,
                mirrorProxy: mirrorProxy,
                hubPubkey:  hub.pubkey,
                // STABLE ACROSS RUNS, and this is the single change that makes the
                // acceptance ladder affordable. These two carry the indexer's parsed
                // chain. Stamping them meant every run built empty databases and
                // replayed the borrowed chain FROM GENESIS before it could assert
                // anything: 5584 blocks and climbing, measured at one to two hours
                // per drill, paid seven times over and growing with every block the
                // shared chain gains. Nothing about that work is per-run, so it is
                // now done once and resumed: a second run replays only the blocks
                // added since the first.
                //
                // The HUB databases keep their stamp and are still dropped, because
                // hub state IS per-run: identities, rounds and mirror rows belong to
                // the federation this run spawns.
                //
                // Pass `freshIndexers: true` for a drill that genuinely needs a node
                // with no history. Nothing needs it today, and a drill reaching for
                // it should say why, because it is buying back the whole replay.
                // A REPLAYED ledger gets its own STABLE name rather than a stamp. It has to
                // be separate from the cloned one, because the two disagree about the same
                // chain by construction and mixing them is the divergence this naming exists
                // to prevent. It has to be stable because the replay is the whole chain from
                // genesis and a stamped name would pay for it again on every run; resuming
                // one costs only the blocks added since.
                indexerDbName: dbName(DB_PREFIX + this.label + (this.freshIndexers ? '_' + stamp : '') +
                    (this.replayChain ? '_Rpl' : '') + '_Ixr' + i),
                mirrorDbName:  hubDbPlan.mirrorDbName,
                hubDbSyncEnabled: hubDbPlan.hubDbSyncEnabled,
                ownsMirrorDb: hubDbPlan.ownsMirrorDb,
                proc: null,
                connector: null
            });
        }
        // Every chain database is ready before the first indexer runs, so one seed
        // from the standing node can be copied inside the venue for the rest.
        await this['_prepareChainDbs']();
        for (let i = 0; i < this.indexerCount; i++) await this['_spawnIndexer'](i);
    }

    /**
     * Seed the first venue chain database from the standing node and copy it to
     * the rest server-side, before any indexer writes to one.
     *
     * Measured 2026-09-29: the client row copy from the standing node took about
     * 1400 s per indexer on a venue with a spinning-disk database and 235 to 568 s
     * on the faster venues, paid once per indexer (five to seven per bridge drive). A copy
     * inside the venue's own schemas is one INSERT ... SELECT per table on the
     * server, needs no new grant (the venue account owns both schemas), and gives
     * every indexer the same seed height. A database that already agrees with the
     * standing node is still reused as before.
     */
    async ['_prepareChainDbs']() {
        if (this.replayChain) return;
        let template = null;
        for (const ix of this.indexers) {
            await this['_cloneChainDbFromStanding'](ix, template);
            ix.chainDbPrepared = true;
            if (!template) template = ix.indexerDbName;
        }
    }

    /**
     * Copy a ready venue chain database into another venue chain database on the
     * server, table by table, with the same table set the standing seed copies.
     */
    async ['_copyChainDbWithinVenue'](fromName, ix) {
        const from = ident(fromName, 'database name');
        const conn = await this['_createChainDbConnection']({
            host: this.hubDb.host, port: parseInt(this.hubDb.port, 10),
            user: this.hubDb.user, password: this.hubDb.pass,
            database: ident(ix.indexerDbName, 'database name'), connectTimeout: 15000,
        });
        const started = Date.now();
        let tables = 0, rows = 0;
        try {
            await conn.query('DROP TABLE IF EXISTS `' + CHAIN_SEED_MARKER + '`');
            // Bulk-load into empty tables; MariaDB 10.6+ builds the indexes by sort.
            await conn.query('SET SESSION FOREIGN_KEY_CHECKS = 0');
            await conn.query('SET SESSION UNIQUE_CHECKS = 0');
            const names = (await conn.query('SHOW FULL TABLES FROM `' + from + '` WHERE Table_type = \'BASE TABLE\''))
                .map((r) => Object.values(r)[0]);
            for (const t of names) {
                // Same exclusions as the standing seed: hub-authored tables are per-run state.
                // The template's own marker is not copied; this copy writes its own when done.
                if (CHAIN_CLONE_SKIP_TABLES.has(t) || t === CHAIN_SEED_MARKER) continue;
                const table = ident(t, 'table name');
                // SHOW CREATE keeps the source AUTO_INCREMENT, as the standing seed does.
                const create = (await conn.query('SHOW CREATE TABLE `' + from + '`.`' + table + '`'))[0]['Create Table'];
                await conn.query('DROP TABLE IF EXISTS `' + table + '`');
                await conn.query(create);
                // Generated columns are computed on insert and cannot be written.
                const cols = (await conn.query('SHOW COLUMNS FROM `' + from + '`.`' + table + '`'))
                    .filter((c) => !/GENERATED/i.test(String(c.Extra || ''))).map((c) => '`' + c.Field + '`');
                tables++;
                if (cols.length === 0) continue;
                const list = cols.join(', ');
                const res = await conn.query('INSERT INTO `' + table + '` (' + list + ') SELECT ' + list +
                    ' FROM `' + from + '`.`' + table + '`');
                rows += Number(res && res.affectedRows !== undefined ? res.affectedRows : 0);
            }
            await writeSeedMarker(conn, from);
        } finally {
            try { await conn.query('SET SESSION FOREIGN_KEY_CHECKS = 1'); } catch (e) { /* closing anyway */ }
            try { await conn.query('SET SESSION UNIQUE_CHECKS = 1'); } catch (e) { /* closing anyway */ }
            await conn.end().catch(() => {});
        }
        console.log('attestMirrorVenue[' + this.label + ']: copied indexer ' + ix.index + '\'s chain database from ' +
                    from + ' inside the venue - ' + tables + ' table(s), ' + rows + ' row(s) in ' +
                    Math.round((Date.now() - started) / 1000) + 's, instead of a second row copy from the standing node.');
    }

    /**
     * Give this venue indexer the STANDING node's chain database instead of
     * letting it replay the chain, and do nothing when it already has one.
     *
     * WHY A COPY AND NOT A REPLAY, measured 2026-09-05 rather than reasoned
     * about. A venue indexer that replayed this chain from genesis produced a
     * DIFFERENT LEDGER from the standing node: the same contract in the same
     * block 3895 is `action_index 791` on the standing node and 586 on the venue
     * one, both counters dense, 139 blocks disagreeing, 278 extra rows on the
     * standing side. By action type the divergence is almost entirely ATTEST,
     * 119 against 17, with EXECUTE, SEND and UNSTAKE following it downstream and
     * every purely chain-derived type identical.
     *
     * That is not a bug in either node. A mirror-era response is a SYSTEM
     * SYNTHESIZED action with a NULL `tx_index` (spec section 4.4), derived from
     * a mirror row the node HELD AT THE TIME; the decoder never carried it, so a
     * node replaying today cannot re-derive it, and every action index after the
     * first divergence shifts. The on-chain ATTEST batches exist precisely so a
     * chain-only node can rebuild that history (section 6), and nothing has ever
     * published one on this chain.
     *
     * The cost of the replay was the whole AT1 ladder: the drill composes its
     * EXECUTE with the contract index the STANDING node reported, the venue node
     * answered `invalid: CONTRACT_ACTION_INDEX (unknown)`, no request existed
     * there for a response to bind to, and ten sessions read the resulting
     * `applied [null,null]` as an applier that does not work.
     *
     * TWO USERS, DELIBERATELY. The venue's own account owns `XChain_%_MVH_%` and
     * cannot read the standing database; the indexer account owns the standing
     * database and cannot write the venue's. So this copies across two
     * connections rather than asking for a grant that would widen either.
     */
    // Route chain connections through one seam for deterministic reuse checks.
    // Keep production ownership in the MariaDB client.
    ['_createChainDbConnection'](options) {
        return mariadb.createConnection(options);
    }

    /**
     * Does this venue chain database hold the SAME LEDGER as the standing node?
     *
     * Compare action numbering and the ledger hash at the lower tip. Lag is not
     * divergence, but matching action counts alone do not prove equal state.
     */
    async ['_chainDbAgreesWithStanding'](ix, srcName) {
        const db = ident(ix.indexerDbName, 'database name');
        let mine = null, theirs = null, mineLedger = null, theirsLedger = null, height = null;
        const src = await this['_createChainDbConnection']({
            host: this.hubDb.host, port: parseInt(this.hubDb.port, 10),
            user: process.env.INDEXER_DB_USER, password: process.env.INDEXER_DB_PASS,
            database: srcName, connectTimeout: 15000,
        });
        try {
            // Compare at the lower tip so lag alone never forces a rebuild.
            const a = await this['_conn'].query('SELECT MAX(block_index) AS hi FROM `' + db + '`.blocks');
            const b = await src.query('SELECT MAX(block_index) AS hi FROM blocks');
            if (a[0].hi === null || b[0].hi === null) return { ok: false, mine, theirs, height };
            height = Math.min(Number(a[0].hi), Number(b[0].hi));
            // Preserve action numbering used by cross-node contract references.
            const m = await this['_conn'].query(
                'SELECT COUNT(*) AS n FROM `' + db + '`.actions WHERE block_index <= ?', [height]);
            const t = await src.query('SELECT COUNT(*) AS n FROM actions WHERE block_index <= ?', [height]);
            mine = Number(m[0].n); theirs = Number(t[0].n);
            // Resolve each ledger hash through its transaction row.
            // Blocks stores only the corresponding transaction id.
            const localHash = await this['_conn'].query(
                'SELECT h.hash AS ledger_hash FROM `' + db + '`.blocks b ' +
                'LEFT JOIN `' + db + '`.index_transactions h ON (h.id = b.ledger_hash_id) ' +
                'WHERE b.block_index = ? LIMIT 1', [height]);
            const standingHash = await src.query(
                'SELECT h.hash AS ledger_hash FROM blocks b ' +
                'LEFT JOIN index_transactions h ON (h.id = b.ledger_hash_id) ' +
                'WHERE b.block_index = ? LIMIT 1', [height]);
            // Refuse reuse when either side has no resolvable ledger hash.
            mineLedger = localHash.length && localHash[0].ledger_hash !== null &&
                localHash[0].ledger_hash !== undefined
                ? String(localHash[0].ledger_hash) : null;
            theirsLedger = standingHash.length && standingHash[0].ledger_hash !== null &&
                standingHash[0].ledger_hash !== undefined
                ? String(standingHash[0].ledger_hash) : null;
            // Require matching action numbering and matching state.
            return { ok: mine === theirs && mineLedger !== null && mineLedger === theirsLedger,
                mine, theirs, mineLedger, theirsLedger, height };
        } catch (e) {
            return { ok: false, mine, theirs, mineLedger, theirsLedger, height };
        } finally {
            await src.end().catch(() => {});
        }
    }

    async ['_reuseChainDbIfMatching'](ix, srcName) {
        // Reuse only a database that agrees at a common height.
        // Treat existing blocks as insufficient because old replay databases may diverge.
        const have = await this['_conn'].query(
            'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
            [ix.indexerDbName, 'actions']);
        if (Number(have[0].c) === 0) return false;
        const marked = await this['_conn'].query(
            'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
            [ix.indexerDbName, CHAIN_SEED_MARKER]);
        if (Number(marked[0].c) === 0) {
            console.log('attestMirrorVenue[' + this.label + ']: indexer ' + ix.index + ' holds a chain database ' +
                        'with no ' + CHAIN_SEED_MARKER + ' marker, so its seed never finished; it is re-seeded.');
            return false;
        }
        const agrees = await this['_chainDbAgreesWithStanding'](ix, srcName);
        // Reuse only when both independent agreement checks pass.
        if (agrees.ok) {
            console.log('attestMirrorVenue[' + this.label + ']: indexer ' + ix.index + ' already agrees with ' +
                        srcName + ' (' + agrees.mine + ' action(s) and the same ledger hash at block ' +
                        agrees.height + '); not re-seeding.');
            return true;
        }
        if (agrees.mine !== null) {
            const why = agrees.mine === agrees.theirs
                ? 'matching action counts but a different ledger hash at block ' + agrees.height
                : agrees.mine + ' action(s) at or below block ' + agrees.height +
                    ' where the standing node holds ' + agrees.theirs;
            console.log('attestMirrorVenue[' + this.label + ']: indexer ' + ix.index + ' has ' + why +
                        '. That is a DIFFERENT LEDGER, not lag, so it is re-seeded from the standing node.');
        }
        return false;
    }

    async ['_seedChainDbFromStanding'](ix, srcName) {
        const src = await this['_createChainDbConnection']({
            host: this.hubDb.host, port: parseInt(this.hubDb.port, 10),
            user: process.env.INDEXER_DB_USER, password: process.env.INDEXER_DB_PASS,
            database: srcName, connectTimeout: 15000,
        });
        const dst = await this['_createChainDbConnection']({
            host: this.hubDb.host, port: parseInt(this.hubDb.port, 10),
            user: this.hubDb.user, password: this.hubDb.pass,
            database: ix.indexerDbName, connectTimeout: 15000,
        });
        const started = Date.now();
        let tables = 0, rows = 0;
        try {
            // The copy is bulk-loaded into an empty schema, so the checks buy
            // nothing and the ordering constraint they impose would force a
            // dependency sort over 131 tables.
            await dst.query('DROP TABLE IF EXISTS `' + CHAIN_SEED_MARKER + '`');
            await dst.query('SET FOREIGN_KEY_CHECKS = 0');
            await dst.query('SET UNIQUE_CHECKS = 0');
            // Read every table at one instant: the standing node commits a block about
            // every 20 s, and a table-by-table read without a snapshot mixes heights.
            await src.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            await src.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');

            const names = (await src.query('SHOW TABLES')).map((r) => Object.values(r)[0]);
            for (const t of names) {
                // Hub-authored tables are NOT chain state. The venue reads them
                // from its own mirror database, which is rebuilt per run from
                // this run's hubs, so copying the standing node's would be both
                // wasted work (price_snapshots alone is ~87 MB here) and a second
                // copy of exactly the cross-run staleness the mirror rebuild
                // exists to prevent.
                if (CHAIN_CLONE_SKIP_TABLES.has(t)) continue;
                rows += await this['_copyChainTable'](src, dst, t);
                tables++;
            }
            await writeSeedMarker(dst, srcName);
        } finally {
            try { await src.query('COMMIT'); } catch (e) { /* closing anyway */ }
            try { await dst.query('SET FOREIGN_KEY_CHECKS = 1'); } catch (e) { /* closing anyway */ }
            await src.end().catch(() => {});
            await dst.end().catch(() => {});
        }
        console.log('attestMirrorVenue[' + this.label + ']: seeded indexer ' + ix.index + ' from ' + srcName +
                    ' - ' + tables + ' table(s), ' + rows + ' row(s) in ' +
                    Math.round((Date.now() - started) / 1000) + 's. It shares the standing node\'s action ' +
                    'numbering by construction rather than by replaying a chain whose mirror-era ATTEST ' +
                    'responses no replay can re-derive.');
    }

    async ['_copyChainTable'](src, dst, table) {
        const create = (await src.query('SHOW CREATE TABLE `' + table + '`'))[0]['Create Table'];
        await dst.query('DROP TABLE IF EXISTS `' + table + '`');
        await dst.query(create);

        // Generated columns are computed on insert and cannot be written.
        const colInfo = (await src.query('SHOW COLUMNS FROM `' + table + '`'))
            .filter((c) => !/GENERATED/i.test(String(c.Extra || '')));
        const cols = colInfo.map((c) => c.Field);
        if (cols.length === 0) return 0;
        const pk = colInfo.filter((c) => String(c.Key) === 'PRI');
        const keyCol = (pk.length === 1 && /int/i.test(String(pk[0].Type))) ? pk[0].Field : null;
        return this['_copyChainTableRows'](src, dst, table, cols, keyCol);
    }

    async ['_copyChainTableRows'](src, dst, table, cols, keyCol) {
        const list = cols.map((c) => '`' + c + '`').join(', ');
        const marks = cols.map(() => '?').join(', ');
        let rows = 0;

        // KEYSET, NOT OFFSET, wherever the table has a single integer
        // primary key. `LIMIT n OFFSET m` re-reads the table from row
        // zero on every page, which made this copy quadratic in table
        // size: measured 2026-09-05 as the regtest database reading
        // 126 MB/s for ten minutes to move a 256 MB seed, on a host that
        // was IO-bound the whole time, at 5 to 15 minutes per indexer.
        // Paging on the key reads each row once. OFFSET stays only as
        // the fallback for a table with a composite or non-integer key,
        // and those are the small ones.
        if (keyCol) {
            let last = null;
            for (;;) {
                const page = await src.query(
                    'SELECT ' + list + ' FROM `' + table + '`' +
                    (last === null ? '' : ' WHERE `' + keyCol + '` > ?') +
                    ' ORDER BY `' + keyCol + '` LIMIT ' + CHAIN_CLONE_PAGE,
                    last === null ? [] : [last]);
                if (!page.length) break;
                await dst.batch('INSERT INTO `' + table + '` (' + list + ') VALUES (' + marks + ')',
                    page.map((r) => cols.map((c) => r[c])));
                rows += page.length;
                last = page[page.length - 1][keyCol];
                if (page.length < CHAIN_CLONE_PAGE) break;
            }
            return rows;
        }

        // Fall back to offsets for tables without one integer primary key.
        for (let off = 0; ; off += CHAIN_CLONE_PAGE) {
            const page = await src.query(
                'SELECT ' + list + ' FROM `' + table + '` LIMIT ' + CHAIN_CLONE_PAGE + ' OFFSET ' + off);
            if (!page.length) break;
            await dst.batch('INSERT INTO `' + table + '` (' + list + ') VALUES (' + marks + ')',
                page.map((r) => cols.map((c) => r[c])));
            rows += page.length;
            if (page.length < CHAIN_CLONE_PAGE) break;
        }
        return rows;
    }

    async ['_cloneChainDbFromStanding'](ix, template) {
        // THE REPLAY PATH: make the database and hand it over empty. `XChainIndexer.start()`
        // calls verifyTables() on its own indexer database, so it builds its schema and then
        // parses the chain from genesis under this tree's rules.
        if (this.replayChain) {
            await this['_conn'].query('CREATE DATABASE IF NOT EXISTS `' +
                ident(ix.indexerDbName, 'database name') + '`');
            console.log('attestMirrorVenue[' + this.label + ']: indexer ' + ix.index +
                        ' REPLAYS the chain into ' + ix.indexerDbName + ' rather than cloning the ' +
                        'standing node. Its ledger is this tree\'s grading of every block, so it ' +
                        'may disagree with the standing node about actions a shipped rule now ' +
                        'refuses, and the first run pays the whole replay.');
            return;
        }

        const srcName = process.env.INDEXER_DB_NAME;
        if (!srcName || !process.env.INDEXER_DB_USER || !process.env.INDEXER_DB_PASS)
            throw new Error(
                'attestMirrorVenue: INDEXER_DB_NAME/USER/PASS must be in the environment to seed a venue ' +
                'indexer from the standing node. Without them the venue would replay the chain and derive ' +
                'a different ledger.');

        await this['_conn'].query('CREATE DATABASE IF NOT EXISTS `' + ident(ix.indexerDbName, 'database name') + '`');
        if (!(await this['_reuseChainDbIfMatching'](ix, srcName))) {
            // A template is a venue database this bring-up already seeded or verified.
            if (template) await this['_copyChainDbWithinVenue'](template, ix);
            else await this['_seedChainDbFromStanding'](ix, srcName);
        }
        await this['_rerecordChainResponseGate'](ix);
    }

    // The extraEnv indexer `i` is spawned with, read by the gate rewrite as well.
    ['_indexerExtraEnv'](i) {
        return withChainResponseEnv(this.chainResponseActivation,
            mergeIndexerExtraEnv(this.regtestGates,
                mergeIndexerExtraEnv(this.indexerExtraEnv, indexerEnvOverlay(this.indexerEnv, i))));
    }

    // The gates this venue arms by name (the chain-response one and `regtestGates`) and the
    // height indexer `i` boots each under, resolved by the spawned indexer tree's own arming
    // rule. One variable may arm several registry keys, and a gate whose spawn leaves the
    // committed value is not listed.
    ['_armedGates'](i) {
        const env = this['_indexerExtraEnv'](i) || {};
        const names = [CHAIN_RESPONSE_ENV, ...Object.keys(this.regtestGates || {})]
            .filter((name) => env[name] !== undefined);
        if (!names.length) return [];
        const src = path.join(this.repoRoot, 'xchain-indexer', 'src');
        const { REGTEST_ARMING } = require(path.join(src, 'protocol_changes', 'shared_rows.js'));
        const { regtestHeight } = require(path.join(src, 'protocol_changes', 'regtest_env.js'));
        const { canonical } = require(path.join(src, 'consensus_rules_digest.js'));
        const network = String(this.network);
        const slots = [network, chainCodeOf(this.coin) + ':' + network];
        const gates = [];
        for (const name of names) {
            const keys = Object.keys(REGTEST_ARMING).filter((key) => REGTEST_ARMING[key].env === name);
            if (!keys.length && name !== CHAIN_RESPONSE_ENV) {
                throw new Error('attestMirrorVenue: the indexer tree arms no gate from ' + name);
            }
            for (const key of keys) {
                const rule = REGTEST_ARMING[key];
                if (!rule.keys.some((slot) => slots.includes(slot))) continue;
                const height = regtestHeight(env[name], rule.armedHeight, rule.label, rule.env);
                if (height !== null) gates.push({ key, height, canonical });
            }
        }
        return gates;
    }

    // Re-record only the rows of the gates this venue arms by name in the copied gate boot
    // record, at the heights this indexer boots under, so its boot guard still refuses any
    // other gate moved at or below the copied tip. A record already holding those heights, as
    // a venue indexer's own does, is left alone.
    async ['_rerecordChainResponseGate'](ix) {
        for (const gate of this['_armedGates'](ix.index)) await this['_rerecordGate'](ix, gate);
    }

    async ['_rerecordGate'](ix, gate) {
        const db = '`' + ident(ix.indexerDbName, 'database name') + '`.events';
        const rows = await this['_conn'].query(
            'SELECT code, data, witness_hash FROM ' + db + ' WHERE code IN (?, ?) ORDER BY id', GATE_BOOT_CODES);
        const plan = planGateRowRewrite(Array.from(rows || []), gate.key, gate.height, gate.canonical);
        if (!plan) return;
        await this['_conn'].query('START TRANSACTION');
        try {
            const res = await this['_conn'].query(
                'UPDATE ' + db + ' SET data = ? WHERE code = ? AND witness_hash = ? AND data = ?',
                [plan.data, GATE_BOOT_CODES[0], plan.oldBatch, plan.oldData]);
            if (Number(res && res.affectedRows) !== 1) {
                throw new Error('attestMirrorVenue[' + this.label + ']: the gate row ' + gate.key + ' in ' +
                    ix.indexerDbName + ' changed while it was being re-recorded');
            }
            await this['_conn'].query(
                'UPDATE ' + db + ' SET witness_hash = ? WHERE code IN (?, ?) AND witness_hash = ?',
                [plan.batch, ...GATE_BOOT_CODES, plan.oldBatch]);
            await this['_conn'].query('COMMIT');
        } catch (e) {
            await this['_conn'].query('ROLLBACK');
            throw e;
        }
        console.log('attestMirrorVenue[' + this.label + ']: re-recorded ' + gate.key + ' (' + JSON.stringify(plan.from) +
                    ' -> ' + gate.height + ') in the gate boot record of ' + ix.indexerDbName + ', so indexer ' +
                    ix.index + ' boots under that height and every gate the venue did not arm stays checked.');
    }

    async ['_spawnIndexer'](i) {
        const ix = this.indexers[i];

        // The chain database comes from the standing node, not from a replay. A
        // bring-up prepares it once; a later respawn (a rebuild) seeds it again.
        if (ix.chainDbPrepared) ix.chainDbPrepared = false;
        else await this['_cloneChainDbFromStanding'](ix);

        // The mirror database is the one NOBODY creates for itself, and that is a
        // property of the code rather than an oversight here: `XChainIndexer.start()`
        // calls verifyTables() on `indexerDb` only, so a missing mirror schema leaves
        // hub_db_sync probing SHOW COLUMNS, logging "not ready for bootstrap" forever,
        // and the barrier never opening on mirror content.
        //
        // AND IT IS DROPPED AND REBUILT EVERY RUN, WHICH IS NOT TIDINESS. Each run
        // gets a FRESH per-run hub database whose `price_snapshots.id` sequence
        // restarts at 1, while a reused venue keeps its mirror database. The
        // mirror applies rows keyed on the HUB'S OWN id, and the price upsert
        // (`hub_db_sync.priceUpsertSql`) excludes `round_number` and `coin_pair`
        // from its ODKU because the duplicate it is written for is the natural
        // key. Collide on the PRIMARY key instead - which is exactly what a stale
        // row at id 12 does when a new hub writes its own id 12 - and MariaDB
        // updates the OLD row: the new row's PRICE lands on the OLD row's PAIR.
        //
        // Measured 2026-09-04 on this venue, and it is the whole of the "the
        // venue oracle publishes a 96x price" report: the mirror served
        // `BTC/USD = 7,676,531` while all five venue hubs held `BTC/USD =
        // 79,603` for that round with a four-validator quorum, and the seeded
        // 100,000 and 2.00 sat in the mirror under `BTC/AUD` and `BTC/CAD`. The
        // oracle was never wrong; the mirror was crossing two runs. The venue
        // node then priced its deploy off that number, refused the fee the
        // harness had paid off the standing node, and no attestation request
        // was ever emitted.
        //
        // Reuse is kept where it pays: the `_Ixr` chain database is what saves
        // the genesis replay. The mirror holds only hub-authored state, which
        // MUST come from this run's hubs, so it is worth nothing across runs.
        if (ix.ownsMirrorDb !== false) {
            await this['_conn'].query('DROP DATABASE IF EXISTS `' + ident(ix.mirrorDbName, 'database name') + '`');
            await this['_conn'].query('CREATE DATABASE `' + ident(ix.mirrorDbName, 'database name') + '`');
            await this['_provisionMirrorSchema'](ix.mirrorDbName);
        }

        const env = buildIndexerEnv({
            coin:    coinCode(this.coin),
            network: this.network,
            apiPort: ix.apiPort,
            indexerDbName: ix.indexerDbName,
            mirrorDbName:  ix.mirrorDbName,
            hubApiUrl:     ix.hubApiUrl,
            // The followed hub's own key; an attached venue's records are the owner's,
            // so this follows the hubs it borrows too.
            hubFeedApiKey: (this.hubs.find((h) => h.index === ix.followsHub) || {}).feedKey,
            hubDbSyncEnabled: ix.hubDbSyncEnabled,
            db:      { host: this.hubDb.host, port: this.hubDb.port, user: this.hubDb.user, pass: this.hubDb.pass },
            decoder: this['_live'].decoder,
            node:    this['_live'].node,
            tracker: this['_live'].tracker,
            // PER-INDEXER graces, layered over the venue-wide set.
            //
            // Every barrier reads the SAME global stream watermark and differs only in
            // the grace it adds, so the grace is the only per-barrier term there is: a
            // barrier whose grace exceeds every other barrier's is the only one that can
            // be unsatisfied while the rest are clear, which is what lets a stall be
            // attributed BY NAME. Per indexer rather than venue-wide because the
            // attribution also needs an unaffected peer to advance past the parked node.
            graces:  Object.assign({}, this.graces, this.indexerGraces[i] || {}),
            feeDestination: this['_live'].feeDestination,
            path: process.env.PATH,
            home: process.env.HOME,
            // Applied LAST by buildIndexerEnv, so a drill can override anything above
            // deliberately: the venue-wide overlay (see the constructor for the one
            // subsystem that needs it) with the PER-INDEX overlay layered over it, and
            // null when neither was given so an unset venue builds the identical
            // environment it always did. One key, on purpose: see mergeIndexerExtraEnv.
            extraEnv: this['_indexerExtraEnv'](i)
        });

        // --no-node-snapshot mirrors the package's own `api` script: the contract
        // VM binding will not load under a Node snapshot, and an attestation
        // callback is an EXECUTE.
        ix.proc = this['_spawn']('indexer' + i, path.join(this.repoRoot, 'xchain-indexer', 'src', 'api.js'),
            ['--no-node-snapshot'], env);

        const up = await waitForChildBoot(ix.proc, async () => {
            try {
                const rows = await this['_conn'].query(
                    'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [ix.indexerDbName]);
                return { ok: Number(rows[0].c) > 0, tables: Number(rows[0].c) };
            } catch (internal) { return { ok: false }; }
        }, { intervalMs: 1000 });
        if (!up.ok) {
            throw new Error('attestMirrorVenue[' + this.label + ']: indexer ' + i + ' never created its schema in ' +
                ix.indexerDbName + ' within ' + up.waitedMs + 'ms' + (up.dead ? ' (the process exited)' : '') +
                '.\n' + this['_tail']('indexer' + i));
        }

        // The schema wait proves the indexer reached its DATABASE, not that its HTTP
        // listener is bound, and those are minutes apart on a cold genesis replay. Every
        // read a drill takes goes through `//status`, so without this wait `start()` returns
        // over a socket that is still refusing and the leg dies in its `before all` hook
        // with ECONNREFUSED rather than a named barrier. Indexers are spawned SERIALLY, so
        // the last one is the exposed one every time: it is the one whose schema ends the
        // wait above with nothing behind it to cover its listener, which is why the refusal
        // lands on the same port on every stack rather than looking like a flake.
        //
        // ANY answer counts, 503 included. A stalled indexer that reports its stall is
        // listening, and a barrier drill's whole subject is a node parked on a stall: a wait
        // for HTTP 200 here would hang exactly the legs this is meant to let run.
        //
        // AN ANSWER WITHOUT `indexerBlock` IS NOT A BOOTED INDEXER. It is some other
        // listener or a half-built status, and every later read would be meaningless, so
        // bring-up keeps waiting and then fails naming the missing field.
        let lacking = null;
        const answering = await waitForChildBoot(ix.proc, async () => {
            try {
                const res = await axios.get(ix.apiUrl + '/status', { timeout: 5_000, validateStatus: () => true });
                const shape = checkStatusHasIndexerBlock(res.data);
                if (!shape.ok) { lacking = 'HTTP ' + res.status + ': ' + shape.reason; return { ok: false }; }
                lacking = null;
                return { ok: true, httpStatus: res.status };
            } catch (internal) { return { ok: false }; }
        }, { intervalMs: 1000 });
        if (!answering.ok) {
            throw new Error('attestMirrorVenue[' + this.label + ']: indexer ' + i + ' never answered /status on ' +
                ix.apiUrl + ' within ' + answering.waitedMs + 'ms' +
                (lacking ? ' (' + lacking + ')' : '') +
                (answering.dead ? ' (the process exited)' : '') +
                '.\n' + this['_tail']('indexer' + i));
        }
        ix.connector = new XChainIndexerConnector('127.0.0.1', ix.apiPort, null);
    }

    /**
     * Seed oracle prices into every venue HUB database, which is where the
     * indexers' mirror pulls them FROM.
     *
     * SEEDED AT THE SOURCE, and the first attempt at this got it wrong in a way
     * worth recording. Writing prices straight into each indexer's mirror
     * database looked right and was silently undone: price_snapshots is a
     * mirrored table, so hub_db_sync's bootstrap repages it from the hub and
     * replaces whatever the harness put there. Measured after that attempt, the
     * seeded rows were simply gone.
     *
     * WHY ANY OF THIS IS NEEDED. A priced action is refused outright when the
     * indexer has no current price for both COIN/USD and XCHAIN/USD, and a
     * contract DEPLOY's constructor is a priced action. The venue's own hubs run
     * an oracle but it does not price XCHAIN: every XCHAIN/USD row they produce
     * arrives status 'skipped' with a NULL price. So the venue indexers refused
     * every constructor, the contract never existed on them, every later call
     * failed as an unknown contract action, and no attestation request was ever
     * emitted there. The applier then had nothing to bind, which is what made a
     * delivered mirror row look like an applier defect for six runs.
     *
     * Rows are written finalized at BOTH the wall clock and slightly behind it,
     * so the staleness window is covered whichever anchor the reader uses, and
     * with a high round number so a real oracle round always wins on recency.
     */
    async ['_seedHubPrices']() {
        // A venue whose hub publishes the pair for real must be able to say so,
        // and this seed would then be writing over live oracle output.
        xchainPrice.refuseSeedIfSuppressed('attestMirrorVenue._seedHubPrices');
        const tick = coinCode(this.coin);
        const now  = Math.floor(Date.now() / 1000);
        // THE SHARED CONSTANT, never a local literal: a guard pins every XCHAIN/USD
        // seed in the tree to the value a real hub publishes, so a second spelling
        // here would price this venue's fees differently from every other suite.
        // Split across two lines on purpose: the seed guard scans any line naming
        // the XCHAIN pair for a pasted price literal, and the coin's own literal
        // sitting beside it reads as exactly that.
        const coinUsd = '100000.00000000';
        const pairs = [[tick + '/USD', coinUsd], ['XCHAIN/USD', xchainPrice.BOOTSTRAP_XCHAIN_USD]];
        let seeded = 0;
        for (const hub of this.hubs) {
            const db = ident(hub.dbName, 'database name');
            for (const [pair, price] of pairs) {
                for (const [round, ts] of [[9000001, now], [9000002, now - 60]]) {
                    try {
                        await this['_conn'].query(
                            'INSERT INTO `' + db + '`.price_snapshots ' +
                            '(round_number, coin_pair, price, reference_block, reference_chain, ' +
                            ' block_timestamp, validator_count, consensus_round, consensus_proof, status) ' +
                            "VALUES (?, ?, ?, 0, 'BTC', ?, 1, 1, '[]', 'finalized') " +
                            'ON DUPLICATE KEY UPDATE price = VALUES(price), status = VALUES(status), ' +
                            ' block_timestamp = VALUES(block_timestamp)',
                            [round, pair, price, ts]);
                        seeded++;
                    } catch (e) {
                        console.log('attestMirrorVenue[' + this.label + ']: could not seed ' + pair +
                            ' into ' + hub.dbName + ' (' + (e && e.message ? e.message.slice(0, 90) : e) + ')');
                    }
                }
            }
        }
        console.log('attestMirrorVenue[' + this.label + ']: seeded ' + seeded +
            ' oracle price row(s) across ' + this.hubs.length + ' hub database(s). The venue oracle ' +
            'does not price XCHAIN, and without a price for both pairs every priced action on a ' +
            'venue indexer is refused and no attestation request is ever emitted there.');
    }

    async ['_provisionMirrorSchema'](dbName) {
        const dir = path.join(this.repoRoot, 'xchain-indexer', 'src', 'sql');
        await this['_conn'].query('USE `' + ident(dbName, 'database name') + '`');
        for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith('.sql')) continue;
            // Strip the license block and every `--` comment before splitting on
            // ';': a trailing comment can carry a semicolon and would otherwise
            // cut a CREATE TABLE in half.
            const sql = fs.readFileSync(path.join(dir, file), 'utf8')
                .replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n\r]*/g, '');
            for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
                try { await this['_conn'].query(stmt); }
                catch (e) { /* a DDL this schema version cannot apply is not this venue's to fix */ }
            }
        }
    }

    /**
     * The venue's capability thresholds, written where each hub reads them.
     *
     * A hub whose capability registry is started and holds NO threshold for a
     * capability refuses to build a snapshot for it at all, deliberately: omitting
     * MIN_STAKE would let each indexer apply its own floor and fork the qualified
     * set. The values are lifted from the hub's own canonical coins registry
     * rather than typed here, so they cannot drift from the floor the hub asserts
     * them against.
     */
    ['_writeCapabilityConfig']() {
        const coins = loadHubModule('src/coins/index.js');
        const cfg = coins.getCoinConfig('BTC', this.network);
        const canonical = (cfg && cfg.STAKING && cfg.STAKING.CAPABILITIES) || null;
        if (!canonical) throw new Error('attestMirrorVenue: the hub coins registry carries no BTC STAKING.CAPABILITIES');
        const caps = {};
        for (const cap of Object.keys(canonical)) caps[cap] = { MIN_STAKE: String(canonical[cap].MIN_STAKE) };
        this['_minStakes'] = caps;
        const file = path.join(this['_cwd'], 'capabilities.json');
        fs.writeFileSync(file, JSON.stringify({ CAPABILITIES: caps }, null, 2));
        return file;
    }

    /**
     * The standing stack's endpoints: the decoder database (the chain, parsed),
     * the coin node RPC, and the BTC indexer the hubs poll.
     *
     * Every coordinate comes from the hub the standing stack already serves, the
     * same route `oracleBatchReplay` takes, so no credential is written to a file
     * or assembled on a command line here.
     */
    async ['_resolveStandingStack']() {
        let cfg = null;
        try {
            const hub = new XChainHubConnector(XChainHubConnector.parseEndpoints());
            if (!(await hub.ping())) {
                this.unavailable = 'stack hub unreachable, cannot discover the ' + this.coin + ' decoder database';
                return null;
            }
            // Asked at the CREDENTIAL TIER: `getallconfigs` serves the real passwords
            // only when the call sets include_secrets and is authorized for it, and
            // that is what lets the decoder credential below come from the oracle
            // itself rather than from a sidecar copy that drifts. See readHubConfigTree.
            const tree = await readHubConfigTree(hub);
            cfg = tree && tree.configs;
            this.configSecretsRedacted = !tree || tree.secretsRedacted;
        } catch (e) {
            this.unavailable = 'stack hub config lookup failed: ' + (e && e.message);
            return null;
        }
        const svc = cfg && cfg[this.coin] && cfg[this.coin][this.network];
        if (!svc) { this.unavailable = 'stack hub has no config for ' + this.coin + '/' + this.network; return null; }

        const dec = svc['xchain-decoder'] || {};
        if (!dec.name) { this.unavailable = 'stack hub config carries no decoder database for ' + this.coin; return null; }

        // The hub stores the CONTAINER-internal database host; a host-side process
        // must use the published one. Same substitution chainRail makes.
        const dbHost = process.env.DATABASE_URL  || '127.0.0.1';
        const dbPort = parseInt(process.env.DATABASE_PORT, 10) || 13306;

        const btcOracle = this['_resolveBtcOracle'](cfg);
        if (!btcOracle) {
            this.unavailable = 'the stack hub names no bitcoin/' + this.network + ' indexer, so the hubs could not ' +
                'be given the Bitcoin capability oracle a responsible set is resolved from';
            return null;
        }

        // Resolved rather than read straight off the tree: the oracle serves a redaction
        // sentinel in place of every password whenever the call was not authorized for its
        // credential tier. Refusing here, with the store named, beats spawning seven
        // children that each die on ER_ACCESS_DENIED four minutes later.
        const cred = resolveDecoderCredential(dec, this.coin, this.network, this.useEnvDecoderCredential);
        if (cred.problem) { this.unavailable = cred.problem; return null; }
        this.decoderCredentialSource = cred.source;

        // PROVE the credential before spawning anything. Resolving one only means some
        // store had a value, and these stores are known to hold stale values: the sidecar
        // keeps whatever the decoder used before its last recreate, and nothing propagates
        // the new one back. Without this probe a stale value is discovered by seven
        // children dying on ER_ACCESS_DENIED several minutes in, and the error names the
        // account rather than the store, which is the wrong thing to go looking at.
        const denied = await this['_probeDecoderAccess'](
            { host: dbHost, port: dbPort, name: dec.name, user: cred.user, pass: cred.pass });
        if (denied) {
            this.unavailable = 'the ' + this.coin + '/' + this.network + ' decoder database credential from ' +
                cred.source + ' does not work: ' + denied + '. The venue needs to read ' + dec.name +
                ' as ' + cred.user + '. These stores drift apart whenever a container is recreated, so ' +
                'reconcile that store with the credential the running decoder actually uses, or set ' +
                'DECODER_DB_PASS in the harness environment, or grant the harness account SELECT on ' +
                dec.name + '.';
            return null;
        }

        return {
            decoder: { host: dbHost, port: dbPort, name: dec.name, user: cred.user, pass: cred.pass },
            node:    svc['node'] || {},
            tracker: svc['xchain-utxo-tracker'] || {},
            feeDestination: await this['_resolveFeeDestination'](svc),
            btcOracle: btcOracle
        };
    }

    /**
     * Can we actually read the decoder database with this credential?
     *
     * Returns null when yes, and a short reason when no. It probes the READ the indexers
     * depend on rather than only the connection, because authenticating and being unable
     * to see the tables are different failures with different fixes: the first is a wrong
     * password, the second a missing grant, and the message has to say which.
     */
    async ['_probeDecoderAccess'](d) {
        let conn = null;
        try {
            conn = await mariadb.createConnection({
                host: d.host, port: d.port, user: d.user, password: d.pass, connectTimeout: 5000
            });
            await conn.query('SELECT 1 FROM `' + ident(d.name, 'database name') + '`.blocks LIMIT 1');
            return null;
        } catch (e) {
            const code = (e && e.code) ? e.code : String(e && e.message);
            if (code === 'ER_ACCESS_DENIED_ERROR') return 'authentication was refused (' + code + ')';
            if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') {
                return 'it authenticates but has no read grant (' + code + ')';
            }
            return code;
        } finally {
            if (conn) { try { await conn.end(); } catch (internal) { /* already closed */ } }
        }
    }

    /**
     * The BTC indexer the hubs poll: the request feed and the capability oracle.
     *
     * Discovered through the standing hub's config oracle. The one substitution is
     * the API port: the hub stores the container-internal one and a host-side
     * process must dial the published one.
     */
    ['_resolveBtcOracle'](cfg) {
        if (this.btcIndexerApiUrl) {
            return { url: this.btcIndexerApiUrl, apiKey: process.env.BTC_INDEXER_API_KEY || process.env.INDEXER_API_KEY || null };
        }
        if (process.env.BTC_INDEXER_API_URL) {
            return { url: process.env.BTC_INDEXER_API_URL, apiKey: process.env.BTC_INDEXER_API_KEY || process.env.INDEXER_API_KEY || null };
        }
        const svc = cfg && cfg['bitcoin'] && cfg['bitcoin'][this.network];
        if (!svc || !svc['xchain-indexer'] || !svc['xchain-indexer'].name) return null;
        const host = process.env.BTC_SERVICE_HOST || 'localhost';
        const port = parseInt(process.env.BTC_INDEXER_API_PORT, 10) || DEFAULT_BTC_INDEXER_API_PORT;
        return {
            url: 'http://' + host + ':' + port,
            apiKey: process.env.BTC_INDEXER_API_KEY || process.env.INDEXER_API_KEY || null
        };
    }

    /**
     * The chain's own fee destination, asked of the standing indexer.
     *
     * Consensus-pinned per-coin configuration with a regtest-only override: every
     * node on one network must hold the same value or their fee verdicts diverge
     * by configuration rather than by anything under test.
     */
    async ['_resolveFeeDestination'](svc) {
        try {
            const code = coinCode(this.coin);
            const host = process.env[code + '_SERVICE_HOST'] || 'localhost';
            let port = process.env[code + '_INDEXER_API_PORT'];
            if (!port) {
                const file = path.resolve(__dirname, '../../.env.' + String(code).toLowerCase());
                if (fs.existsSync(file)) {
                    try { port = require('dotenv').parse(fs.readFileSync(file)).INDEXER_API_PORT; }
                    catch (internal) { /* fall through to the hub's own value */ }
                }
            }
            // The published port BEFORE the hub's own value: the config oracle stores the
            // container-internal port, so using it from the host dials nothing and the
            // fee destination silently resolves to null. The hub's value stays as the
            // last resort for a coin this map does not know.
            if (!port) port = PUBLISHED_INDEXER_API_PORT[code];
            if (!port) port = svc['xchain-indexer'] && svc['xchain-indexer'].port;
            if (!port) return null;
            const conn = new XChainIndexerConnector(host, port,
                process.env[code + '_INDEXER_API_KEY'] || process.env.INDEXER_API_KEY || null);
            const sched = await conn.call('feeschedule', {});
            if (!sched || sched.error || !sched.feeDestination) return null;
            return String(sched.feeDestination);
        } catch (e) {
            return null;
        }
    }

    // ---- handles --------------------------------------------------------

    // Validator pubkeys in hub-index order. Stake THESE, or no request will ever
    // select this venue's hubs.
    getPubkeys() { return this.hubs.map((h) => h.pubkey); }

    hub(i)     { return this.hubs[i]; }
    indexer(i) { return this.indexers[i]; }

    // The identities the hubs sign with. Handed back so a suite can stake them
    // BEFORE start() (pass them in as opts.identities) or read the generated set
    // afterwards; never logged by this file.
    identities() { return this['_identities'].map((id) => ({ pubkeyHex: id.pubkeyHex, privkeyHex: id.privkeyHex })); }

    /**
     * The responsible set for a request, computed the way the indexer computes it.
     *
     * A MIRROR, and named as one: it re-applies the shared ranking in
     * `attestationHelper.computeResponsibleSigners`, which is itself pinned against
     * the indexer's `computeResponsibleSet`.
     *
     * PREFER `responsibleSetFromHub` WHERE IT CAN ANSWER: the hub's
     * `getattestationresponsibleset` RPC resolves the set through the hub's own
     * engines, so it cannot drift from a live round the way a re-implementation can. It
     * answers for PENDING requests only. Once the round has finalized, prefer
     * `responsibleSetFromMirror`: that reads the pubkeys that actually signed, from the
     * row itself, and is not a mirror of anything.
     *
     * `validators` defaults to this venue's own hubs, which is correct only when
     * they are the ONLY staked attestation keys on the chain; on a shared chain
     * pass the full session-staked set (`attestationHelper.getSessionStakedValidators`).
     */
    responsibleSetFor(requestId, opts) {
        opts = opts || {};
        const validators = opts.validators
            || this.hubs.map((h) => ({ pubkey: h.pubkey, source: opts.sourceOf ? opts.sourceOf(h) : null, weight: opts.weight || null }));
        const chosen = computeResponsibleSigners(
            requestId,
            opts.redundancy === undefined ? VENUE_REDUNDANCY : opts.redundancy,
            validators,
            opts.snapshotBlock,
            this.network,
            opts.minStake);
        return chosen.map((v) => String(v.pubkey).toLowerCase());
    }

    /**
     * The responsible set for a PENDING request, from one hub's own engines.
     *
     * `getattestationresponsibleset` (`xchain-hub/src/api.js:1713`) resolves the
     * capability snapshot, the provider floor and the widening step through the same
     * objects a live round uses, so this is the authoritative pre-finalization answer
     * and the only one that cannot drift from what the hub will actually do. It refuses
     * once the request is no longer pending, which is why a drill that needs the draw
     * takes it BEFORE the round can finish.
     *
     * Returns `{responsible, redundancy, widen, block_index}` with lower-cased pubkeys,
     * or `{error}`; never throws on an answering hub, so a caller can print the refusal
     * rather than losing it in a stack trace. Full pubkeys, not the 16-character
     * fingerprints `captureFederationState` prints, because mapping a drawn member back
     * to a venue hub index needs the whole key.
     */
    async responsibleSetFromHub(hubIndex, requestId) {
        const hub = this.hubs[hubIndex];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
        if (!hub.proc) return { error: 'hub ' + hubIndex + ' is stopped' };
        let res = null;
        try {
            res = await axios.post(hub.apiUrl, {
                jsonrpc: '2.0', id: Date.now(),
                method: 'getattestationresponsibleset', params: { request_id: String(requestId) },
            }, { timeout: 10_000, validateStatus: () => true });
        } catch (e) {
            return { error: 'hub ' + hubIndex + ' unreachable: ' + (e && e.message) };
        }
        const body = res && res.data;
        if (body && body.error) return { error: 'rpc error: ' + JSON.stringify(body.error) };
        const result = body && body.result;
        if (!result || result.error) return { error: (result && result.error) || 'no result in the answer' };
        if (!Array.isArray(result.responsible)) return { error: 'no responsible set: ' + JSON.stringify(result) };
        return {
            responsible: result.responsible.map((p) => String(p).toLowerCase()),
            redundancy:  Number(result.redundancy),
            widen:       Number(result.widen),
            block_index: Number(result.block_index),
        };
    }

    /** One hub's `getattestationstats`, or `{error}`. Carries `fetch_count` (ZC2). */
    async attestationStatsOf(hubIndex) {
        const hub = this.hubs[hubIndex];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
        if (!hub.proc) return { error: 'hub ' + hubIndex + ' is stopped' };
        let res = null;
        try {
            res = await axios.post(hub.apiUrl, {
                jsonrpc: '2.0', id: Date.now(), method: 'getattestationstats', params: {},
            }, { timeout: 10_000, validateStatus: () => true });
        } catch (e) {
            return { error: 'hub ' + hubIndex + ' unreachable: ' + (e && e.message) };
        }
        const body = res && res.data;
        if (body && body.error) return { error: 'rpc error: ' + JSON.stringify(body.error) };
        const result = body && body.result;
        if (!result || result.error) return { error: (result && result.error) || 'no result in the answer' };
        return result;
    }

    /** The venue hub index that signs with `pubkey`, or -1. */
    hubIndexForPubkey(pubkey) {
        const want = String(pubkey || '').toLowerCase();
        for (const hub of this.hubs) {
            if (String(hub.pubkey).toLowerCase() === want) return hub.index;
        }
        return -1;
    }

    // The pubkeys that actually signed the finalized row, read from an indexer's
    // mirror. Authoritative, and available only once the row has arrived.
    async responsibleSetFromMirror(indexerIndex, requestId) {
        const rows = await this.readMirrorRows(indexerIndex, { requestId: requestId });
        if (rows.length === 0) return null;
        let keys = rows[0].signer_pubkeys;
        if (typeof keys === 'string') { try { keys = JSON.parse(keys); } catch (internal) { return null; } }
        return Array.isArray(keys) ? keys.map((k) => String(k).toLowerCase()) : null;
    }

    // The indexer whose followed hub is OUTSIDE the given responsible set.
    pickIndexerOutsideResponsibleSet(responsiblePubkeys) {
        return pickOutsideIndexer(this.indexers, responsiblePubkeys);
    }

    // ---- driving --------------------------------------------------------

    // Stop one hub's process, leaving its database and its proxy in place so
    // startHub() brings the SAME hub back rather than a new one. This is the
    // anti-wedge lever: an indexer whose hub is gone must park on the barrier and
    // resume with no divergence when it returns.
    async stopHub(i) {
        const hub = this.hubs[i];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + i);
        await this['_kill'](hub.proc);
        hub.proc = null;
        hub.connector = null;
    }

    async startHub(i) {
        const hub = this.hubs[i];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + i);
        if (hub.proc) return;
        await this['_spawnHub'](i);
    }

    /**
     * The code root hub `i`'s process runs from: its `hubRepoRoots` entry, else the
     * venue's `repoRoot`. Resolved and checked at construction (resolveHubRepoRoots),
     * so this is a read, and it is what `_spawnHub` and every restart through
     * `startHub` use, so a hub comes back on the same bytes it first ran on. Legs
     * record it in their evidence beside the SHA it points at.
     */
    hubRepoRoot(i) {
        const root = this.hubRepoRoots[i];
        if (root === undefined) throw new Error('attestMirrorVenue: no hub ' + i);
        return root;
    }

    /**
     * Point a STOPPED hub at another source tree, so its next `startHub` is an upgrade: same
     * database, key, ports and proxy, different code. Refused while the hub runs, because the
     * recorded root would then name bytes the live process is not running.
     */
    setHubRepoRoot(i, root) {
        this['_assertHubStopped'](i, 'change the source tree');
        this.hubRepoRoots[i] = resolveHubRepoRoots({ [i]: root }, this.hubCount, this.repoRoot)[i];
    }

    /**
     * Layer `overlay` over a STOPPED hub's own environment for its next `startHub`. It serves
     * settings that only exist once the hubs are up, such as the URL of an indexer that
     * follows them.
     */
    setHubEnv(i, overlay) {
        this['_assertHubStopped'](i, 'change the environment');
        this.hubEnv = Object.assign({}, this.hubEnv, {
            [i]: mergeIndexerExtraEnv(indexerEnvOverlay(this.hubEnv, i), overlay) || {}
        });
    }

    ['_assertHubStopped'](i, action) {
        const hub = this.hubs[i];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + i);
        if (this.attachHubs) throw new Error('attestMirrorVenue: hub ' + i + ' belongs to the owner venue');
        if (hub.proc) throw new Error('attestMirrorVenue: stop hub ' + i + ' before you ' + action);
    }

    /**
     * Write ONE `attestation_responses` row straight into hub databases, then make
     * the followers pick it up.
     *
     * THE LEVER ZC4 NEEDS AND NOTHING ELSE PROVIDES. Every other row on this venue is
     * produced by a round: five honest hubs agreeing on one artifact. The fall-through
     * (`utility.selectApplicableAttestationResponses` above the zero-conf height) is
     * about what an indexer does with a row it CANNOT admit, and no honest federation
     * will make one. So the row is written where a finalized row lives, at the source,
     * and travels the ordinary mirror path from there.
     *
     * THE INSERT ALONE IS NOT ENOUGH, and this is the half that is easy to get wrong.
     * A hub broadcasts `row:inserted` from `AttestationResponseMirror.insertAndBroadcast`;
     * a row that appears in the table by other means is announced to nobody, so a
     * follower sitting on a live WebSocket never hears about it. What delivers it is the
     * BOOTSTRAP: `attestation_responses` is a FULL_REPAGE table on the indexer side
     * (xchain-indexer/src/hub/hub_db_sync.js FULL_REPAGE_TABLES), so every reconnect
     * re-pages it from `since_id=0` and the injected row arrives with the rest.
     * Dropping each follower's proxied sockets is therefore part of the injection, not
     * a tidy-up, and it is the same mechanism `releaseMirrorTable` already relies on.
     *
     * COLUMNS COME FROM THE ROW, never from a list kept here: a second copy of the hub's
     * MIRROR_COLUMNS would go stale the first time a column is added, and silently write
     * a row shaped unlike the ones under test. Pass a row read back off a hub, minus its
     * `id`, with the fields the drill wants changed.
     *
     * WHICH MIRRORED TABLE, and why it is a parameter rather than the one name this method
     * was born with. Every mirrored hub table travels the same path, and a drill that has to
     * inject a row the federation would never sign needs whichever table its own leg lives in:
     * the bridge rail's AT4 perturbs a `bridge_transfers` row (a bad signature, a pubkey
     * outside the snapshot, a foreign network, an out leg over the escrow) and asserts the
     * destination applies none of them. Defaulting to `attestation_responses` with its own
     * natural key keeps every existing caller byte-identical; the first run of AT4 wrote
     * `bridge_transfers` columns into `attestation_responses` and died on
     * `Unknown column 'transfer_id' in 'INSERT INTO'`, which is what this closes.
     *
     * @param {object} row      column name -> value; keys are validated as identifiers
     * @param {object} [opts]   `{hubs: [i], reconnect: false, table, key}`; hubs defaults to
     *                          every hub an indexer actually follows, which is the only set
     *                          that can reach a follower at all; `table` defaults to
     *                          `attestation_responses` and `key` to that table's natural key
     * @returns {Promise<Array>} one `{hub, inserted, id}` per hub written
     */
    async injectMirrorRow(row, opts) {
        const o = opts || {};
        const cols = Object.keys(row || {}).filter((c) => c !== 'id');
        if (cols.length === 0) {
            throw new Error('attestMirrorVenue: injectMirrorRow was given no columns to write');
        }
        for (const c of cols) ident(c, 'mirror row column');
        const table = ident(String(o.table || 'attestation_responses'), 'mirror table');
        const keyCols = (Array.isArray(o.key) && o.key.length)
            ? o.key.map((c) => ident(c, 'mirror key column'))
            : ['network', 'request_id', 'effective_time'];
        for (const c of keyCols) {
            if (!cols.includes(c)) {
                throw new Error('attestMirrorVenue: injectMirrorRow cannot read back a ' + table +
                    ' row without its key column ' + c + ', so it cannot say whether the row ' +
                    'is reachable at all');
            }
        }

        const hubIndexes = (Array.isArray(o.hubs) && o.hubs.length)
            ? o.hubs.slice()
            : Array.from(new Set(this.indexers.map((ix) => ix.followsHub)));

        const written = [];
        for (const hubIndex of hubIndexes) {
            const hub = this.hubs[hubIndex];
            if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
            const db = ident(hub.dbName, 'database name');
            // INSERT IGNORE, exactly as the hub's own writer does: the natural key is
            // (network, request_id, effective_time), and re-running a drill against a
            // hub that already holds the row must be ordinary traffic rather than an
            // error the caller has to distinguish from a real failure.
            const res = await this['_conn'].query(
                'INSERT IGNORE INTO `' + db + '`.`' + table + '` ' +
                '(' + cols.map((c) => '`' + c + '`').join(', ') + ') ' +
                'VALUES (' + cols.map(() => '?').join(', ') + ')',
                cols.map((c) => (row[c] === undefined ? null : row[c])));
            // Read the id back rather than trusting insertId, which is 0 on an ignored
            // insert. The id is what the follower pages on, so a drill that cannot name
            // it cannot say the row was reachable at all.
            const back = await this['_conn'].query(
                'SELECT id FROM `' + db + '`.`' + table + '` ' +
                'WHERE ' + keyCols.map((c) => '`' + c + '` = ?').join(' AND ') + ' LIMIT 1',
                keyCols.map((c) => row[c]));
            written.push({
                hub:      hubIndex,
                inserted: !!(res && Number(res.affectedRows) > 0),
                id:       (back && back[0]) ? Number(back[0].id) : null,
            });
        }

        if (o.reconnect !== false) {
            for (const ix of this.indexers) {
                if (!hubIndexes.includes(ix.followsHub)) continue;
                ix.mirrorProxy.dropSockets();
            }
        }
        return written;
    }

    /**
     * Remove ONE row that `injectMirrorRow` wrote, from the hub databases AND from every
     * venue indexer's mirror copy, so a drill leaves nothing behind for the next case.
     *
     * WHY BOTH PLACES. The hub is where the injection landed, so a later reconnect would
     * re-page the row back if only the mirror copy went. The mirror copy is what the
     * indexer reads every block, and deleting at the hub alone never reaches it: a
     * follower learns a deletion only from a `row:deleted` live event, which the hub
     * broadcasts from its own retraction paths and never for a row it did not write.
     *
     * WHY IT MATTERS. An injected `bridge_transfers` row the destination refuses without
     * a settlement record (a quorum or token-row refusal) stays finalized and due on
     * every block, and the settle pass caps due rows, not applied ones, at
     * XBRIDGE_MAX_PER_BLOCK. Left in place, three AT5 rows took three of the 25 slots
     * in token AT8 (cap) and held the FUFU rail unsettled for token AT8 (invariant).
     * Removing an unapplied mirror row is the product's own meaning of a retraction:
     * it is never applied.
     *
     * @param {object} keyValues  the row's key columns -> values (e.g. `{transfer_id}`)
     * @param {object} [opts]     `{hubs: [i], table, mirrors: false}`; hubs defaults to the
     *                            hubs this venue's indexers follow, table to
     *                            `attestation_responses`; `mirrors: false` skips the copies
     * @returns {Promise<{hubs: Array, mirrors: Array}>} one `{hub|indexer, deleted}` each
     */
    async deleteMirrorRow(keyValues, opts) {
        const o = opts || {};
        const keyCols = Object.keys(keyValues || {});
        if (keyCols.length === 0) {
            throw new Error('attestMirrorVenue: deleteMirrorRow was given no key columns, ' +
                'and an unkeyed DELETE would empty the table');
        }
        for (const c of keyCols) {
            ident(c, 'mirror key column');
            if (keyValues[c] === undefined || keyValues[c] === null) {
                throw new Error('attestMirrorVenue: deleteMirrorRow key column ' + c + ' has no value');
            }
        }
        const table = ident(String(o.table || 'attestation_responses'), 'mirror table');
        const where = keyCols.map((c) => '`' + c + '` = ?').join(' AND ');
        const args = keyCols.map((c) => keyValues[c]);

        const hubIndexes = (Array.isArray(o.hubs) && o.hubs.length)
            ? o.hubs.slice()
            : Array.from(new Set(this.indexers.map((ix) => ix.followsHub)));
        const out = { hubs: [], mirrors: [] };
        for (const hubIndex of hubIndexes) {
            const hub = this.hubs[hubIndex];
            if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
            const db = ident(hub.dbName, 'database name');
            const res = await this['_conn'].query('DELETE FROM `' + db + '`.`' + table + '` WHERE ' + where, args);
            out.hubs.push({ hub: hubIndex, deleted: Number(res && res.affectedRows) || 0 });
        }
        if (o.mirrors !== false) {
            for (const ix of this.indexers) {
                const db = ident(ix.mirrorDbName, 'database name');
                const res = await this['_conn'].query('DELETE FROM `' + db + '`.`' + table + '` WHERE ' + where, args);
                out.mirrors.push({ indexer: ix.index, deleted: Number(res && res.affectedRows) || 0 });
            }
        }
        return out;
    }

    /**
     * Starve indexer `i`'s mirror of ONE table, indefinitely, until released.
     *
     * Route-level and edge-scoped: the hub keeps writing, keeps gossiping and keeps
     * serving that table to every other follower, and every OTHER table keeps
     * flowing to this indexer, watermark and schema version included. That is what
     * leaves the other barriers satisfied so the one under test can be the only
     * thing holding a block.
     *
     * This is NOT the gossip lever. To make a hub learn a row late, use
     * `delayHubGossip`; to make an indexer learn it late, use `delayMirrorTable`.
     */
    withholdMirrorTable(indexerIndex, table) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        ix.mirrorProxy.withholdTable(table);
    }

    /** Hold every row of `table` for `ms` before serving it to indexer `i`. */
    delayMirrorTable(indexerIndex, table, ms) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        ix.mirrorProxy.delayTable(table, ms);
    }

    /**
     * Stop filtering `table` for indexer `i`.
     *
     * Drops the mirror socket by default, which is what makes the release a real
     * recovery rather than a permanent hole: rows withheld from the live stream are
     * never resent, so the indexer has to re-bootstrap to pick them up, and
     * `attestation_responses` re-pages from id 0 when it does.
     */
    releaseMirrorTable(indexerIndex, table, opts) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        ix.mirrorProxy.releaseTable(table, opts);
    }

    /**
     * Freeze indexer `i`'s view of the hub's admission heights at `map`, while rows,
     * `ts` and every other field keep flowing.
     *
     * `map` is `{table: {chain: height}}`, e.g.
     * `{cross_chain_matches: {BTC: 812}}`. The pin rides all three carriers (the
     * `watermark` heartbeat, the `ready` frame every reconnect reads, and the ten
     * REST snapshot pages a poll-mode bootstrap reads), because any one of them left
     * live lets the follower re-read the true height and the leg then passes for the
     * wrong reason.
     *
     * THIS IS THE ONLY LEVER THAT REACHES A HEIGHT-KEYED MEMBER. `withholdMirrorTable`
     * cannot: it passes watermark and heartbeat frames through by design.
     */
    pinMirrorHeights(indexerIndex, map) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        ix.mirrorProxy.pinHeights(map);
    }

    /** Stop pinning indexer `i`'s heights; no reconnect unless asked. */
    releaseMirrorHeights(indexerIndex, opts) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        ix.mirrorProxy.releaseHeights(opts);
    }

    /** Per-carrier tally of what the height pin actually rewrote on this edge. */
    mirrorHeightPinStats(indexerIndex) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        return JSON.parse(JSON.stringify(ix.mirrorProxy.heightPinStats));
    }

    /**
     * Refuse to let a leg claim a height pin held anything it never rewrote.
     *
     * A pin that rewrote nothing is indistinguishable, from the block loop's side,
     * from no pin at all: the node commits, the leg sees the commit it expected in
     * the release phase and reads green. That happens for two different reasons and
     * both are silent, so both are named here: the hub published no `heights` map at
     * all (`absent`), or it published one that carries no entry for the pinned table
     * or chain (`unmatched`).
     *
     * `carriers` defaults to the heartbeat and the snapshot pages, the two a leg sees
     * without forcing a reconnect; a leg that drops the socket asserts `ready` too.
     */
    assertMirrorHeightPinObserved(indexerIndex, opts) {
        const o = opts || {};
        const carriers = o.carriers || ['watermark', 'snapshot'];
        const stats = this.mirrorHeightPinStats(indexerIndex);
        const failed = [];
        for (const carrier of carriers) {
            const tally = stats[carrier];
            if (!tally) throw new Error('attestMirrorVenue: no height pin carrier named ' + carrier);
            if (tally.pinned <= 0) failed.push(carrier + ' (' + JSON.stringify(tally) + ')');
        }
        if (failed.length > 0) {
            throw new Error('attestMirrorVenue: the height pin on indexer ' + indexerIndex +
                ' rewrote nothing on ' + failed.join(', ') + '. An `absent` count means the hub ' +
                'publishes no heights map on that carrier yet; an `unmatched` count means it ' +
                'publishes one without the pinned table or chain. Either way this leg proves ' +
                'nothing about a height-keyed member.');
        }
        return stats;
    }

    /** What one indexer's mirror proxy actually held back, for a failure message. */
    mirrorProxyStats(indexerIndex) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        return Object.assign({ filters: Array.from(ix.mirrorProxy.filters.entries()) }, ix.mirrorProxy.stats);
    }

    // Delay every byte on a connection terminating at hub i. See P2pDelayProxy
    // for why this and not an env knob or a signal, and for the exact scope.
    delayHubGossip(i, ms) {
        const hub = this.hubs[i];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + i);
        hub.proxy.setDelay(ms);
    }

    releaseHubGossip(i) { this.delayHubGossip(i, 0); }

    /**
     * Freeze a whole hub process with SIGSTOP.
     *
     * The blunt instrument, kept for a case that wants the hub unresponsive on
     * EVERY surface at once. It is not the gossip-delay lever: it also stops the
     * hub answering `/hub-db/*`, so an indexer following a frozen hub loses its
     * mirror stream too and any barrier it holds is ambiguous about which of the
     * two caused it.
     */
    freezeHub(i) {
        const hub = this.hubs[i];
        if (!hub || !hub.proc) throw new Error('attestMirrorVenue: hub ' + i + ' is not running');
        hub.proc.kill('SIGSTOP');
        hub.frozen = true;
    }

    unfreezeHub(i) {
        const hub = this.hubs[i];
        if (!hub || !hub.proc) throw new Error('attestMirrorVenue: hub ' + i + ' is not running');
        hub.proc.kill('SIGCONT');
        hub.frozen = false;
    }

    // Block until an indexer has committed up to `height`. Watches its OWN
    // `blocks` table rather than an endpoint: the claim is about what the node's
    // database ends up holding, and a health endpoint can report progress the
    // block transaction later rolls back.
    async waitForHeight(indexerIndex, height, opts) {
        opts = opts || {};
        const ix = this.indexers[indexerIndex];
        const db = ident(ix.indexerDbName, 'database name');
        const target = Number(height);
        const result = await waitFor(async () => {
            if (ix.proc && ix.proc.exitCode !== null) return { ok: false, dead: true };
            try {
                const rows = await this['_conn'].query('SELECT MAX(block_index) AS h FROM `' + db + '`.blocks');
                const at = rows[0].h === null ? null : Number(rows[0].h);
                return { ok: at !== null && at >= target, at: at };
            } catch (internal) { return { ok: false, at: null }; }
        }, { timeoutMs: opts.timeoutMs || 30 * 60 * 1000, intervalMs: opts.intervalMs || 2000 });
        if (!result.ok) {
            const at = result.last && result.last.at;
            throw new Error('attestMirrorVenue[' + this.label + ']: indexer ' + indexerIndex + ' reached block ' +
                at + ' of ' + target + ' after ' + result.waitedMs + 'ms.\n' + this['_tail']('indexer' + indexerIndex));
        }
        return result;
    }

    // ---- reading --------------------------------------------------------

    /**
     * One hub's `/hub-db/snapshot/attestation_responses` route, as an indexer
     * bootstrapping its mirror would see it.
     *
     * Returns the parsed body ({table, rows, count, watermark, schema_version}).
     * Reading the ROUTE rather than the hub's table is the point: the venue's
     * claim is that these hubs SERVE the mirror, and a direct database read would
     * pass on a hub whose HTTP surface never came up.
     */
    async hubSnapshot(hubIndex, opts) {
        opts = opts || {};
        const hub = this.hubs[hubIndex];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
        const url = hub.apiUrl + '/hub-db/snapshot/attestation_responses' +
            '?since_id=' + (opts.sinceId || 0) + (opts.limit ? '&limit=' + opts.limit : '');
        // The route is gated once the hub carries a feed key (see buildHubEnv).
        const headers = hub.feedKey ? { 'x-api-key': hub.feedKey } : {};
        const res = await axios.get(url, { timeout: opts.timeoutMs || 10_000, headers: headers, validateStatus: () => true });
        if (res.status !== 200) {
            throw new Error('attestMirrorVenue: hub ' + hubIndex + ' answered ' + res.status +
                ' on the attestation_responses snapshot route');
        }
        return res.data;
    }

    /**
     * The `attestation_responses` rows one HUB holds, in its own table.
     *
     * The SOURCE side of the mirror, and it answers two questions no follower can.
     * `finalized_at` is the hub's wall clock at quorum and is deliberately off the
     * wire (it is the one column two hubs may disagree on), so a mined-to-mirrored
     * measurement that does not want to be a measurement of when the drill happened
     * to look has to read it here. And a row a drill INJECTED (`injectMirrorRow`) is
     * a row of this table by definition, so "did it survive" is asked here too.
     *
     * `SELECT *` rather than a column list, on purpose: this is what the injector
     * clones, and a list kept here would drop a column added to the hub's writer and
     * inject rows shaped unlike the real ones.
     */
    async hubMirrorRows(hubIndex, opts) {
        opts = opts || {};
        const hub = this.hubs[hubIndex];
        if (!hub) throw new Error('attestMirrorVenue: no hub ' + hubIndex);
        const db = ident(hub.dbName, 'database name');
        let sql = 'SELECT * FROM `' + db + '`.attestation_responses';
        const params = [];
        if (opts.requestId) { sql += ' WHERE request_id = ?'; params.push(String(opts.requestId)); }
        sql += ' ORDER BY id ASC';
        return plain(await this['_conn'].query(sql, params));
    }

    /**
     * The mirrored `attestation_responses` rows an indexer actually holds.
     *
     * Read from the indexer's MIRROR database, which is where hub_db_sync writes
     * them, and never from the hub's own table: the two agreeing is the whole
     * claim, so reading the source and calling it the destination would make the
     * assertion vacuous.
     */
    async readMirrorRows(indexerIndex, opts) {
        opts = opts || {};
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        const db = ident(ix.mirrorDbName, 'database name');
        let sql = 'SELECT id, network, request_id, request_action_index, request_block_index, provider_id, ' +
                  'status, response_payload, response_hash, meta, effective_time, signer_pubkeys, signatures, ' +
                  'widen, batch_action_index FROM `' + db + '`.attestation_responses';
        const params = [];
        if (opts.requestId) { sql += ' WHERE request_id = ?'; params.push(String(opts.requestId)); }
        sql += ' ORDER BY id ASC';
        return plain(await this['_conn'].query(sql, params));
    }

    // The indexer's `/status`, parsed. Carries `stallReason`, `stallClass`,
    // `stallClearsAt`, `degraded` and the block counters: the anti-wedge leg reads
    // `attest_response_sync_barrier` out of `stallReason` here.
    //
    // RETRIES A DROPPED SOCKET, AND NOTHING ELSE. `validateStatus` accepts every HTTP
    // status on purpose, because a stalled indexer reporting 503 is an ANSWER and is
    // frequently the very state a barrier drill is asserting. A transport failure is the
    // absence of an answer: the socket hung up, the connection reset, the read timed out
    // before any response line arrived. Those two are not the same event and only the
    // second is safe to repeat, so the retry keys on `error.response` being absent and a
    // status of any kind returns on the first attempt, unretried and unmodified.
    //
    // WHY IT EXISTS. This was one unretried `axios.get`, so a single dropped socket
    // anywhere in a leg threw straight out of the venue and killed the leg in whatever
    // `before all` hook or poll loop happened to be reading. Measured across two full
    // aggregate drives, `statusOf` threw in four legs: at0, at0b and venue.smoke on the
    // 2026-09-17 drive (ECONNREFUSED, the indexer's listener not yet bound, since fixed
    // upstream by waiting for it) and ab1 on the 2026-09-18 drive (socket hang up, mid
    // leg, on an indexer that was up and had answered many times already). Waiting for
    // the listener at bring-up cured the first shape and could not cure the second.
    async statusOf(indexerIndex) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        let lastError = null;
        for (let attempt = 0; attempt < STATUS_TRANSPORT_ATTEMPTS; attempt++) {
            try {
                const res = await axios.get(ix.apiUrl + '/status',
                    { timeout: 10_000, validateStatus: () => true });
                return { httpStatus: res.status, body: res.data };
            } catch (error) {
                // A response of ANY status is an answer and must not be retried; without
                // one this is a transport failure and repeating it is safe.
                if (error && error.response) throw error;
                lastError = error;
                await sleep(STATUS_TRANSPORT_RETRY_MS);
            }
        }
        const reason = lastError && lastError.message ? lastError.message : String(lastError);
        const wrapped = new Error('attestMirrorVenue[' + this.label + ']: indexer ' + indexerIndex +
            ' did not answer /status on ' + ix.apiUrl + ' in ' + STATUS_TRANSPORT_ATTEMPTS +
            ' attempts, the last failing before any HTTP status arrived: ' + reason);
        wrapped.cause = lastError;
        throw wrapped;
    }

    async stallClassOf(indexerIndex) {
        const s = await this.statusOf(indexerIndex);
        return { stallClass: s.body && s.body.stallClass, stallReason: s.body && s.body.stallReason,
                 stallClearsAt: s.body && s.body.stallClearsAt, degraded: s.body && s.body.degraded };
    }

    /**
     * Whether an indexer's mirror is up, as far as anything observable says.
     *
     * COMPOSITE, and deliberately explicit about why. Neither `/status` nor the
     * `health` JSON-RPC reports hub-mirror connectivity or a per-table mirror
     * watermark, so "the mirror is connected" is not a field this can read; what
     * it can establish is that the indexer answers, that its mirror database
     * carries the mirrored table, and that hub_db_sync has paged the followed
     * hub's rows into it (row counts equal, once the hub has any). Callers get all
     * three parts back rather than one boolean, so an assertion can say which half
     * failed.
     */
    async mirrorConnected(indexerIndex) {
        const ix = this.indexers[indexerIndex];
        if (!ix) throw new Error('attestMirrorVenue: no indexer ' + indexerIndex);
        const status = await this.statusOf(indexerIndex);
        let tablePresent = false;
        let mirrorRows = null;
        try {
            const rows = await this['_conn'].query(
                'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
                [ix.mirrorDbName, 'attestation_responses']);
            tablePresent = Number(rows[0].c) > 0;
            if (tablePresent) {
                const cnt = await this['_conn'].query('SELECT COUNT(*) AS c FROM `' +
                    ident(ix.mirrorDbName, 'database name') + '`.attestation_responses');
                mirrorRows = Number(cnt[0].c);
            }
        } catch (internal) { tablePresent = false; }
        const hubRows = await this.hubSnapshot(ix.followsHub).then((s) => Number(s.count)).catch(() => null);
        return {
            answering:    status.httpStatus === 200 || status.httpStatus === 503,
            httpStatus:   status.httpStatus,
            stallClass:   status.body && status.body.stallClass,
            followsHub:   ix.followsHub,
            tablePresent: tablePresent,
            mirrorRows:   mirrorRows,
            hubRows:      hubRows,
            connected:    (status.httpStatus === 200 || status.httpStatus === 503) && tablePresent &&
                          hubRows !== null && mirrorRows !== null && mirrorRows >= hubRows
        };
    }

    logTail(which) { return this['_tail'](which); }

    // ---- process plumbing ------------------------------------------------

    ['_spawn'](which, script, nodeArgs, env) {
        this['_logs'][which] = this['_logs'][which] || [];
        const proc = spawn(process.execPath, [...nodeArgs, script], {
            cwd: this['_cwd'], env: env, stdio: ['ignore', 'pipe', 'pipe']
        });
        // ATTEST_VENUE_LOG_DIR: ALSO append every child line to
        // <dir>/<label>-<which>.log. The in-memory tail is only ever printed by a
        // failing assertion, and mocha prints those at the END of the run: a drill
        // killed by an outer timeout (AT5, 2026-09-05, 40 min into a 30 min silent
        // wait after its first case failed) takes every hub's explanation with it.
        // Append, never truncate, so a re-run on the same label keeps the history.
        let sink = null;
        const logDir = process.env.ATTEST_VENUE_LOG_DIR;
        if (logDir) {
            try {
                fs.mkdirSync(logDir, { recursive: true });
                sink = fs.openSync(path.join(logDir, this.label + '-' + which + '.log'), 'a');
                fs.writeSync(sink, '\n=== ' + new Date().toISOString() + ' spawn ' + which + ' pid ' + proc.pid + ' ===\n');
            } catch (e) {
                sink = null;
                console.log('attestMirrorVenue[' + this.label + ']: no on-disk log for ' + which + ': ' + (e && e.message));
            }
            proc.once('exit', () => { if (sink !== null) { try { fs.closeSync(sink); } catch (internal) { /* closed */ } sink = null; } });
        }
        const keep = (buf) => {
            if (sink !== null) { try { fs.writeSync(sink, String(buf)); } catch (internal) { /* disk is best effort */ } }
            const lines = String(buf).split('\n').filter((l) => l.length > 0);
            const log = this['_logs'][which];
            log.push(...lines);
            if (log.length > LOG_TAIL_LINES) log.splice(0, log.length - LOG_TAIL_LINES);
        };
        proc.stdout.on('data', keep);
        proc.stderr.on('data', keep);
        proc.on('error', (e) => keep('spawn error: ' + (e && e.message)));
        return proc;
    }

    ['_tail'](which) {
        const log = this['_logs'][which] || [];
        return '  last ' + log.length + ' line(s) from ' + which + ':\n    ' + log.join('\n    ');
    }

    async ['_kill'](proc) {
        // A child killed by a signal has exitCode null and signalCode set; it is
        // already dead and will never emit 'exit' again, so waiting would hang.
        if (!proc || proc.exitCode !== null || proc.signalCode) return;
        // A frozen process cannot handle SIGTERM; wake it first or the kill waits
        // out its whole budget and then SIGKILLs.
        try { proc.kill('SIGCONT'); } catch (internal) { /* not frozen */ }
        const ended = new Promise((resolve) => proc.once('exit', resolve));
        proc.kill('SIGTERM');
        const settled = await Promise.race([ended.then(() => true), sleep(15_000).then(() => false)]);
        if (!settled) { proc.kill('SIGKILL'); await ended; }
    }

    // ---- teardown -------------------------------------------------------

    /**
     * Give everything back, in reverse order, never letting one failure skip the
     * rest: indexers, hubs, proxies, then every database this venue created, then
     * the working directory, and finally the shared MariaDB handle if this venue
     * is the one that started it.
     */
    async stop() {
        const problems = [];
        const attempt = async (label, fn) => {
            try { await fn(); } catch (e) { problems.push(label + ': ' + (e && e.message)); }
        };

        for (const ix of this.indexers) await attempt('indexer ' + ix.index + ' stop', async () => this['_kill'](ix.proc));
        for (const ix of this.indexers) {
            await attempt('mirror proxy ' + ix.index + ' stop',
                async () => ix.mirrorProxy && ix.mirrorProxy.stop());
        }
        // Attached hubs belong to another venue: not killed, not dropped, not ours.
        const ownedHubs = this.attachHubs ? [] : this.hubs;
        for (const hub of ownedHubs)    await attempt('hub ' + hub.index + ' stop',    async () => this['_kill'](hub.proc));
        for (const hub of ownedHubs)    await attempt('proxy ' + hub.index + ' stop',  async () => hub.proxy && hub.proxy.stop());

        if (this['_conn']) {
            // THE INDEXER DATABASES SURVIVE unless this venue made them throwaway.
            // They hold the parsed chain, which is the expensive thing and is not
            // per-run; dropping them is what forced a genesis replay on every
            // drill. Hub databases are still dropped: their contents belong to the
            // federation this run spawned and mean nothing to the next.
            const names = []
                .concat(this.freshIndexers
                    ? this.indexers.filter((ix) => ix.ownsMirrorDb !== false).map((ix) => ix.mirrorDbName)
                    : [])
                .concat(this.freshIndexers ? this.indexers.map((ix) => ix.indexerDbName) : [])
                .concat(ownedHubs.map((h) => h.dbName));
            for (const name of names) {
                if (!name) continue;
                await attempt('drop ' + name, async () =>
                    this['_conn'].query('DROP DATABASE IF EXISTS `' + ident(name, 'database name') + '`'));
            }
            await attempt('conn close', async () => this['_conn'].end());
            this['_conn'] = null;
        }

        this.indexers = [];
        this.hubs = [];

        if (this['_cwd']) {
            await attempt('cwd', async () => fs.rmSync(this['_cwd'], { recursive: true, force: true }));
            this['_cwd'] = null;
        }
        if (this.hubDb && this['_ownsHubDb']) {
            await attempt('hub db stop', async () => this.hubDb.stop());
            this.hubDb = null;
        }

        if (problems.length > 0) console.warn('attestMirrorVenue[' + this.label + ']: teardown problems: ' + problems.join(' | '));
        return problems;
    }
}

// Coin name to the three-letter code every per-chain env var is keyed on. Kept
// local so the venue can build a node without entering a rail.
const COIN_CODE_MAP = { bitcoin: 'BTC', litecoin: 'LTC', dogecoin: 'DOGE' };
function coinCode(coin) {
    return COIN_CODE_MAP[coin] || String(coin).toUpperCase().slice(0, 3);
}

/**
 * Re-sign one mirror row's canonical with a given set of keys.
 *
 * THE CANONICAL COMES FROM THE HUB'S OWN MODULES, and that is the whole design of
 * this helper. A second implementation of the signable bytes in the test tree is
 * the thing at6's header refuses to add, and for good reason: a drill that builds
 * its own canonical proves whatever its copy happens to say. `buildResponseCanonicalRaw`
 * and `buildEquivCanonical` are the two functions the leader signs with and the
 * indexer's verifier rebuilds with, so a row signed here is signed over exactly the
 * bytes the verifier will check, and the ONLY thing wrong with it is who signed.
 *
 * That precision is what ZC4 needs. A row carrying garbage signatures is refused
 * too, with the same string, so a drill that injected garbage could not tell the
 * responsible-set gate from a bytes-are-junk gate.
 *
 * @param {object} row       a mirror row (network, request_id, provider_id, status,
 *                           response_hash, meta, effective_time), typically read off a hub
 * @param {Array}  signers   `[{pubkeyHex, privkeyHex}]`
 * @param {number} requestBlock  the request's own block, which selects the EQUIV wrapper
 * @param {string} network
 * @returns {{signer_pubkeys: string, signatures: string, canonical: string}}
 */
function signMirrorRowAs(row, signers, requestBlock, network) {
    const canon = loadHubModule('src/attestation/attest_response_canonical.js');
    const eq    = loadHubModule('src/consensus/equivocation_header.js');
    const rid   = String(row.request_id).toLowerCase();

    let raw = canon.buildResponseCanonicalRaw({
        requestId:     rid,
        providerId:    String(row.provider_id),
        responseHash:  String(row.response_hash),
        status:        String(row.status),
        meta:          row.meta == null ? '' : String(row.meta),
        effectiveTime: Number(row.effective_time),
    });
    // The header rides the canonical from its own activation height on, keyed on the
    // REQUEST's block exactly as the verifier keys it. Asked rather than assumed: on a
    // venue where it is inert, wrapping would produce bytes nothing verifies.
    if (eq.isEquivHeaderActive(Number(requestBlock), String(network))) {
        raw = eq.buildEquivCanonical(eq.ENGINE_TAGS.ATTEST, rid, 0, raw);
    }

    const signed = (signers || []).map((s) => {
        const id = new ValidatorIdentity(s.privkeyHex);
        // DERIVED, never taken from the caller. A pubkey that does not belong to the
        // private key beside it produces a signature nothing verifies, and the row is
        // then refused for the wrong reason with the right string: exactly the
        // indistinguishable failure this helper exists to rule out.
        if (s.pubkeyHex && String(s.pubkeyHex).toLowerCase() !== id.pubkeyHex.toLowerCase()) {
            throw new Error('attestMirrorVenue: signer pubkey ' + String(s.pubkeyHex).slice(0, 16) +
                '... does not belong to the private key given with it (derives ' +
                id.pubkeyHex.slice(0, 16) + '...)');
        }
        return { pubkey: id.pubkeyHex.toLowerCase(), sig: id.sign(raw).toLowerCase() };
    });
    return {
        // Ordered exactly as the signature list is, which is the pairing rule the hub's
        // own writer states: the pubkey at index i signed the signature at index i.
        signer_pubkeys: JSON.stringify(signed.map((s) => s.pubkey)),
        signatures:     JSON.stringify(signed),
        canonical:      raw,
    };
}

/**
 * Inject a row that no node may admit, for a request that has an honest one.
 *
 * WHAT MAKES IT INERT rather than merely different: the signers are outside the
 * request's responsible set. That is refused deterministically on every node, at
 * `attest_response_verify.js:319`, with `invalid: insufficient valid signatures
 * (N/M)`, and a refused mirror row writes NOTHING at all: no action index, no
 * verdict row, no mark on the request. It stays in the mirror table for audit and
 * for the on-chain batch, which is what ZC4 asserts.
 *
 * WHAT MAKES IT LOAD-BEARING: a SMALLER `effective_time` puts it at the HEAD of the
 * selector's candidate order (effective_time ASC, response_hash ASC), so it is the
 * row the old single-choice selector would have picked and re-picked at every block
 * until the deadline. Above the zero-conf height the applier falls through it to
 * the honest row in the same block, and that is the whole of §5.
 *
 * THE TEMPLATE IS AN HONEST ROW, read back off a hub rather than composed here: it
 * carries the network, the payload, the response hash and the provider the real
 * round produced, so the injected row differs from a valid one in exactly two
 * fields and nothing else can explain a refusal.
 *
 * @param {AttestMirrorVenue} venue
 * @param {object} opts
 * @param {object|string} opts.request        the request row (`request_id`, `block_index`)
 *                                            or the bare request id
 * @param {number} opts.effectiveTime         the injected row's signed stamp
 * @param {Array}  opts.signers               `[{pubkeyHex, privkeyHex}]`, outside the set
 * @param {Array}  [opts.hubs]                hubs to write to (default: every followed hub)
 * @returns {Promise<{row: object, written: Array}>}
 */
async function writeInertMirrorRow(venue, opts) {
    const o = opts || {};
    const req = (typeof o.request === 'string') ? { request_id: o.request } : (o.request || {});
    const requestId = String(req.request_id || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(requestId)) {
        throw new Error('attestMirrorVenue: writeInertMirrorRow needs a 64-hex request id, got ' + requestId);
    }
    if (!Array.isArray(o.signers) || o.signers.length === 0) {
        throw new Error('attestMirrorVenue: writeInertMirrorRow needs at least one signer identity');
    }
    const effectiveTime = Number(o.effectiveTime);
    if (!Number.isInteger(effectiveTime) || effectiveTime < 0) {
        throw new Error('attestMirrorVenue: writeInertMirrorRow needs an integer effectiveTime, got ' +
            o.effectiveTime);
    }

    // The honest row, from whichever hub holds one. REFUSES rather than composing a
    // template: without a real row there is nothing for the injected one to lose the
    // tie-break to, and the drill would be asserting fall-through with nothing to fall
    // through to.
    let template = null;
    for (const hub of venue.hubs) {
        const rows = await venue.hubMirrorRows(hub.index, { requestId: requestId });
        if (rows.length > 0) { template = rows[0]; break; }
    }
    if (!template) {
        throw new Error('attestMirrorVenue: no hub holds a mirror row for ' + requestId.slice(0, 16) +
            '..., so there is no honest row to inject an inert sibling beside');
    }
    if (Number(template.effective_time) === effectiveTime) {
        throw new Error('attestMirrorVenue: the injected effective_time ' + effectiveTime +
            ' equals the honest row\'s, so the two collide on the mirror\'s (network, request_id, ' +
            'effective_time) key and only one row would exist');
    }

    const requestBlock = (req.block_index !== undefined && req.block_index !== null)
        ? Number(req.block_index) : Number(template.request_block_index);
    const signed = signMirrorRowAs(
        Object.assign({}, template, { effective_time: effectiveTime }),
        o.signers, requestBlock, String(template.network));

    const row = Object.assign({}, template, {
        effective_time: effectiveTime,
        signer_pubkeys: signed.signer_pubkeys,
        signatures:     signed.signatures,
        // The receiver's own audit stamp on an honest row; on this one it is simply the
        // moment of injection, and nothing consumes it.
        finalized_at:   Math.floor(Date.now() / 1000),
    });
    delete row.id;

    const written = await venue.injectMirrorRow(row, { hubs: o.hubs });
    return { row: row, written: written };
}

module.exports = {
    AttestMirrorVenue,
    P2pDelayProxy,
    HubDbMirrorProxy,
    // The mirror-row injector (zero-confirmation-flip spec §10 ZC4, D73-D79). The row
    // builder is exported beside it because it is the only piece that can be falsified
    // without a venue: it is a pure function of the template, the keys and the height.
    writeInertMirrorRow,
    signMirrorRowAs,
    // The mirror proxy's pure decision layer, exported so the fault injection can be
    // falsified without a venue.
    snapshotTableOf,
    mirrorFilterVerdict,
    filterSnapshotBody,
    readServerFrames,
    mirrorFrameTable,
    // The height pin's pure layer, exported for the same reason: the three carriers
    // can be driven with synthetic payloads without a rail, a hub or a database.
    pinHeightsInPayload,
    pinHeightsInFrameText,
    encodeServerTextFrame,
    HEIGHT_PIN_FRAME_TYPES,
    MIRROR_WITHHOLD,
    MIRROR_DELAY,
    MIRROR_PASS,
    MIRROR_DROP,
    MIRROR_HOLD,
    // The pure composition layer, exported for test/unit/helpers/attestMirrorVenue.test.js.
    assignFollowedHubs,
    hubExtraEnvFor,
    withChainResponseEnv,
    resolveChainResponseActivation,
    resolveRegtestGates,
    CHAIN_RESPONSE_ENV,
    MIRROR_ERA_CHAIN_RESPONSE_HEIGHT,
    planPorts,
    portCount,
    resolveVenueBasePort,
    resolveRailVenueBasePort,
    checkStatusHasIndexerBlock,
    DEFAULT_VENUE_BASE_PORT,
    VENUE_BASE_PORT_ENV,
    RUNNER_SLOT_ENV,
    buildHubEnv,
    buildIndexerEnv,
    pickOutsideIndexer,
    assertTimingInvariants,
    resolveWindowKeying,
    assertLlmAvailable,
    llmProbes,
    hubCredentialEnv,
    HUB_LLM_CREDENTIAL_KEYS,
    resolveWindowKeyingFrom,
    resolveDecoderCredential,
    HUB_CONFIG_REDACTION,
    coinCode,
    resolveRepoRoot,
    resolveHubRepoRoots,
    attachedCoinVenueOpts,
    secondCoinHubEnv,
    indexerEnvOverlay,
    mergeIndexerExtraEnv,
    indexerHubDbPlan,
    resolveChainOnlyIndexers,
    // The barrier family and the gap between it and the grace table the venue pins.
    MIRROR_BARRIERS,
    mirrorBarrierReasons,
    gracedBarrierReason,
    ungracedMirrorBarrierReasons,
    DEFAULT_HUB_COUNT,
    BOOT_WAIT_MS,
    waitForChildBoot,
    DEFAULT_INDEXER_COUNT,
    DEFAULT_FORWARD_S,
    DEFAULT_BATCH_WINDOW_S,
    DEFAULT_GRACE_S,
    DEFAULT_ATTESTATION_POLL_MS,
    DEFAULT_ATTESTATION_ROUND_TIMEOUT_MS,
    GOSSIP_HOP_BUDGET_S,
    WINDOW_KEY_SIGNED,
    WINDOW_KEY_WALL_CLOCK,
    DB_PREFIX,
    VENUE_REDUNDANCY
};
