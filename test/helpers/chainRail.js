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
 * MULTI-CHAIN RAIL: run the single-chain e2e helpers against a SECOND coin
 * inside one process.
 *
 * Every helper in this suite (cryptoHelper, transactionHelper, gasHelper,
 * stakeHelper, vmHelper, attestationHelper, nativeFeeHelper) reaches its stack
 * through the globals initialCheck sets: COIN/NETWORK/COIN_CODE plus the seven
 * connectors and indexerDatabase. That is fine for a suite that lives on one
 * chain and it is why test/sdk/** has been BTC-only in practice; a drill that
 * has to interleave legs on two chains in one flow (an ATTEST v0 on LTC, its
 * materialized v3 on BTC, the v1 back on BTC, the v4 back on LTC) cannot use a
 * per-run env file the way test/sdk/helpers/dexDogeSetup.js does.
 *
 * A rail is that same global set, captured as an object. `withRail(rail, fn)`
 * swaps the globals in, runs fn, and restores them, so EVERY existing helper
 * works verbatim on the second chain with no fork of its logic. Two details
 * make that honest rather than a trick:
 *
 *   1. Endpoints come from env (published HOST ports; the hub only knows the
 *      container-internal ones), while node RPC and indexer DB CREDENTIALS are
 *      discovered from the hub, exactly as test/parity/helpers/parityBoot.js does. No
 *      secret is written here or logged.
 *   2. Helpers that MEMOIZE per-chain state are dropped from the require cache
 *      on every swap. nativeFeeHelper caches the resolved fee mode + fee
 *      destination in a module-level `_feeMode`; carrying BTC's destination
 *      onto LTC would attach a fee output paying the wrong address, and every
 *      fee-bearing action on the second chain would index
 *      `invalid: insufficient fee`. Consumers require it lazily inside their
 *      functions, so dropping the cache entry is enough.
 *
 * The node RPC is part of the rail and IS probed by railFailures, because
 * transactionHelper broadcasts through it: a stale hub-stored password answers
 * 401 and the only symptom a caller sees is "the sent tx didn't appear in the
 * blockchain". Credentials therefore prefer the environment and the per-chain
 * .env.<code> file over the hub's install-time copy.
 ********************************************************************/

'use strict';

const dotenv                    = require('dotenv');
const path                      = require('path');
const fs                        = require('fs');
const BlockchainConnector        = require('../../src/blockchain_connector.js');
const XChainUtxoTrackerConnector = require('../../src/XChainUtxoTrackerConnector.js');
const XChainEncoderConnector     = require('../../src/XChainEncoderConnector.js');
const XChainDecoderConnector     = require('../../src/XChainDecoderConnector.js');
const XChainIndexerConnector     = require('../../src/XChainIndexerConnector.js');
const XChainExplorerConnector    = require('../../src/XChainExplorerConnector.js');
const XChainHubConnector         = require('../../src/XChainHubConnector.js');
const RegtestMinerConnector      = require('../../src/regtest_miner_connector.js');
const Database                   = require('../../src/db.js');
const CryptoNetworks             = require('../../src/crypto_networks');

const COIN_CODE_MAP = { bitcoin: 'BTC', litecoin: 'LTC', dogecoin: 'DOGE' };

// Published host ports of an `xchain-node` multi-coin regtest stack. These match
// the port blocks the suite's own .env / .env.ltc / .env.doge already use, so a
// standard stack needs no extra configuration; anything non-standard is set per
// coin code (LTC_ENCODER_API_PORT, DOGE_INDEXER_API_PORT, ...).
const DEFAULT_PORTS = {
    BTC:  { node: 3020, tracker: 3021, decoder: 3022, encoder: 3023, indexer: 3024, miner: 3025 },
    LTC:  { node: 3220, tracker: 3221, decoder: 3222, encoder: 3223, indexer: 3224, miner: 3225 },
    DOGE: { node: 3120, tracker: 3121, decoder: 3122, encoder: 3123, indexer: 3124, miner: 3125 },
};

const PORT_FIELDS = [
    ['node', 'NODE_PORT'],
    ['tracker', 'UTXO_TRACKER_API_PORT'],
    ['decoder', 'DECODER_API_PORT'],
    ['encoder', 'ENCODER_API_PORT'],
    ['indexer', 'INDEXER_API_PORT'],
    ['miner', 'REGTEST_MINER_API_PORT'],
];

// Globals a rail owns. Restoring exactly this list is what makes withRail safe
// to nest inside a suite bootstrapped by initialCheck.
const RAIL_GLOBALS = [
    'COIN', 'NETWORK', 'NETWORK_OBJECT', 'COIN_CODE',
    'nodeConnector', 'utxoTrackerConnector', 'encoderConnector', 'decoderConnector',
    'indexerConnector', 'explorerConnector', 'indexerDatabase', 'regtestMinerConnector',
];

// Env vars a rail owns, because a helper reads them directly rather than through
// a global (hubMirrorTopology.localParams -> the price-snapshot fixtures).
//
// FEE_DESTINATION is on the list because nativeFeeHelper.resolveFeeDestination
// prefers it over asking the indexer, and an xchain-node e2e container carries
// the LEG coin's destination under that generic name. Left in place across a
// swap, every fee output the second chain's helpers inject pays the first
// chain's address: measured on the first two-stack litecoin matrix leg
// (2026-09-16), the BTC gas lock paid LTC's regtest destination, the BTC
// indexer saw no fee output, fell back to XCHAIN-balance mode and refused the
// lock with `insufficient funds (FEE)`. A rail therefore carries its own value
// or none, and none makes nativeFeeHelper ask that chain's `feeschedule`, the
// source of truth.
const HUB_ENV = [
    'HUB_DB_HOST', 'HUB_DB_PORT', 'HUB_DB_NAME', 'HUB_DB_USER', 'HUB_DB_PASS',
    'HUB_SOURCE_DB_HOST', 'HUB_SOURCE_DB_PORT', 'HUB_SOURCE_DB_NAME',
    'HUB_SOURCE_DB_USER', 'HUB_SOURCE_DB_PASS',
];
const RAIL_ENV = [
    'COIN', 'NETWORK', 'INDEXER_DB_NAME', 'INDEXER_DB_USER', 'INDEXER_DB_PASS',
    'FEE_DESTINATION', ...HUB_ENV,
];

// Helper modules that memoize chain-specific state at module scope.
const MEMOIZING_HELPERS = [
    require.resolve('./nativeFeeHelper'),
    require.resolve('./priceSnapshotHelper'),
    require.resolve('./hubMirrorTopology'),
];

function activeCoinCode() {
    if (global.COIN_CODE) return String(global.COIN_CODE).toUpperCase();
    const coin = global.COIN || process.env.COIN;
    return COIN_CODE_MAP[coin] || (coin ? String(coin).toUpperCase().slice(0, 3) : null);
}

function activeRailIsIsolated(code) {
    const defaults = DEFAULT_PORTS[code];
    if (!defaults) return false;
    return PORT_FIELDS.some(([field, key]) => {
        const configured = parseInt(process.env[key], 10);
        return Number.isFinite(configured) && configured !== defaults[field];
    });
}

// A run that routes any rail through <CODE>_SERVICE_HOST is a container stack (the
// nightly xchain-node two-stack legs): its own port keys are container ports, never
// the published blocks, and the routed rail's published defaults are deliberate. Only
// a host run with shifted ports and no routed rail is an isolated stack.
function stackIsIsolated() {
    const routed = Object.keys(process.env).some(
        (key) => /^[A-Z]+_SERVICE_HOST$/.test(key) && process.env[key]);
    return !routed && activeRailIsIsolated(activeCoinCode());
}

function resolveRailPorts(code) {
    const defaults = DEFAULT_PORTS[code] || {};
    const activeCode = activeCoinCode();
    const isolated = activeCode && activeCode !== code && stackIsIsolated();
    const resolved = {};
    for (const [field, key] of PORT_FIELDS) {
        const envKey = code + '_' + key;
        const configured = process.env[envKey];
        if (isolated && !configured && defaults[field] !== undefined) {
            throw new Error('[chainRail] isolated ' + activeCode + ' rail cannot use shared ' +
                code + ' port ' + defaults[field] + '; set ' + envKey);
        }
        resolved[field] = configured ? parseInt(configured, 10) : defaults[field];
    }
    resolved.explorer = parseInt(process.env.EXPLORER_API_PORT, 10) || 18080;
    return resolved;
}

// Per-chain env file (.env.ltc / .env.doge), the shape this suite already uses to
// run a second coin. Parsed, never loaded into process.env, so it cannot shadow
// the running chain's own settings.
function readChainEnvFile(code) {
    const file = path.resolve(__dirname, '../../.env.' + String(code).toLowerCase());
    if (!fs.existsSync(file)) return {};
    try { return dotenv.parse(fs.readFileSync(file)); }
    catch (e) { return {}; }
}

function resolveNodeConfigSidecar(coin, network = 'regtest') {
    const filename = coin + '-' + network + '.local';
    const rel = path.join('xchain-node', 'config', filename);
    const candidates = [
        process.env.XCHAIN_NODE_CONFIG_DIR && path.join(process.env.XCHAIN_NODE_CONFIG_DIR, filename),
        path.resolve(__dirname, '../../..', rel),
        path.resolve(__dirname, '../../../..', rel),
    ].filter(Boolean);
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function readNodeConfigSidecar(coin, network) {
    const file = resolveNodeConfigSidecar(coin, network);
    if (!file) return { file: null, values: {} };
    try { return { file, values: dotenv.parse(fs.readFileSync(file)) }; }
    catch (e) { return { file, values: {} }; }
}

function venueCredentialStores(code, chainEnv, ix, sidecar) {
    const lowerCode = code.toLowerCase();
    return [
        { name: code + '_INDEXER_DB_PASS in the environment', value: process.env[code + '_INDEXER_DB_PASS'] },
        { name: 'INDEXER_DB_PASS in .env.' + lowerCode, value: chainEnv.INDEXER_DB_PASS },
        { name: "the hub's install-time config", value: ix.pass },
        { name: sidecar.file || 'the ' + lowerCode + ' node config sidecar', value: sidecar.values.INDEXER_DB_PASS },
    ].filter((store) => store.value !== undefined && store.value !== null && store.value !== '');
}

async function probeVenueDbPassword(params, pass) {
    const db = new Database(params.host, params.port, params.name, params.user, pass);
    try { return await db.ping(); }
    catch (e) { return false; }
    finally {
        if (db.pool && typeof db.pool.end === 'function') {
            try { await db.pool.end(); } catch (e) {}
        }
    }
}

async function reconcileVenueDbCredential(coin, network = 'regtest') {
    const code = COIN_CODE_MAP[coin] || String(coin).toUpperCase().slice(0, 3);
    const chainEnv = readChainEnvFile(code);
    const sidecar = readNodeConfigSidecar(coin, network);
    const hub = new XChainHubConnector(XChainHubConnector.parseEndpoints());
    const cfg = await hub.getAllConfig();
    const svc = cfg && cfg[coin] && cfg[coin][network];
    const ix = (svc && svc['xchain-indexer']) || {};
    const stores = venueCredentialStores(code, chainEnv, ix, sidecar);
    const candidates = new Map();
    for (const store of stores) {
        if (!candidates.has(store.value)) candidates.set(store.value, []);
        candidates.get(store.value).push(store.name);
    }
    if (candidates.size <= 1) return { agree: true, checked: stores.length };

    const db = resolveIndexerDb(code, chainEnv, ix);
    const params = {
        host: process.env.DATABASE_URL || '127.0.0.1',
        port: parseInt(process.env.DATABASE_PORT, 10) || 13306,
        name: db.name || sidecar.values.INDEXER_DB_NAME,
        user: db.user || sidecar.values.INDEXER_DB_USER,
    };
    const stale = [];
    for (const [pass, names] of candidates) {
        if (!(await probeVenueDbPassword(params, pass))) stale.push(...names);
    }
    if (stale.length) {
        throw new Error('[chainRail] ' + coin + '/' + network +
            ' indexer DB credential stores disagree; stale: ' + stale.join(', '));
    }
    throw new Error('[chainRail] ' + coin + '/' + network +
        ' indexer DB credential stores disagree, but the database accepted every candidate from: ' +
        stores.map((store) => store.name).join(', '));
}

// Node RPC credentials, in precedence order:
//   1. <CODE>_NODE_USER / <CODE>_NODE_PASSWORD in the environment
//   2. NODE_USER / NODE_PASSWORD from .env.<code>
//   3. the hub's stored node credentials
// The hub is LAST on purpose: its copy is written at install time and goes stale
// whenever the node's conf is regenerated, which surfaces as a 401 deep inside a
// broadcast rather than at startup (the documented hub-auto-discovery trap).
function resolveNodeCreds(code, chainEnv, hubNode) {
    const user = process.env[code + '_NODE_USER'] || chainEnv.NODE_USER || (hubNode && hubNode.user);
    const pass = process.env[code + '_NODE_PASSWORD'] || chainEnv.NODE_PASSWORD || (hubNode && hubNode.pass);
    return { user, pass };
}

// The indexer DATABASE credential, on the SAME ladder and for the same reason,
// which it did not have until 2026-09-03:
//   1. <CODE>_INDEXER_DB_NAME / _USER / _PASS in the environment
//   2. INDEXER_DB_NAME / _USER / _PASS from .env.<code>
//   3. the hub's stored copy
//
// WHY THE HUB IS LAST HERE TOO. The header above already says the hub's node
// credential is written at install time and goes stale; the DB credential is
// written by the same install and goes stale the same way, and it was the one
// field with no way to correct it. Measured on the regtest acceptance venue
// 2026-09-03: an `xchain-node update` rotated the per-coin indexer DB passwords
// to fresh per-coin values (the live containers and MariaDB agreed on them, and
// so did the per-coin config files), while the hub kept serving ONE
// install-time password for BOTH coins. Every DOGE-rail suite then failed at
// bring-up on `pool failed to retrieve a connection from pool`, and no
// operator action could fix it: this hub runs with consensus enabled, so an
// `updateconfig` push becomes a PROPOSAL that a single hub can never commit
// (its committed seq stayed 0), which means the stale copy is not correctable
// from outside. A venue whose hub cannot be re-pointed must still be drivable.
//
// The resolved SOURCE is reported (never the value) so drift is visible in the
// run's own output instead of being discovered by a connection failure.
function resolveIndexerDb(code, chainEnv, ix) {
    const pick = (key) => {
        const envKey = code + '_INDEXER_DB_' + key;
        if (process.env[envKey]) return { value: process.env[envKey], from: envKey };
        if (chainEnv['INDEXER_DB_' + key]) return { value: chainEnv['INDEXER_DB_' + key], from: '.env.' + code.toLowerCase() };
        return { value: ix && ix[key.toLowerCase() === 'name' ? 'name' : key.toLowerCase()], from: 'hub' };
    };
    const name = pick('NAME'), user = pick('USER'), pass = pick('PASS');
    return {
        name: name.value, user: user.value, pass: pass.value,
        sources: { name: name.from, user: user.from, pass: pass.from },
    };
}

function railEnvValue(code, chainEnv, key) {
    return process.env[code + '_' + key] || chainEnv[key] || undefined;
}

function createRailEnv(coin, network, code, chainEnv, db, isolated) {
    const env = {
        COIN: coin,
        NETWORK: network,
        INDEXER_DB_NAME: db.name,
        INDEXER_DB_USER: db.user,
        INDEXER_DB_PASS: db.pass,
        FEE_DESTINATION: process.env[code + '_FEE_DESTINATION']
            || chainEnv['XCHAIN_FEE_DESTINATION_' + code + '_' + String(network).toUpperCase()]
            || chainEnv.FEE_DESTINATION
            || undefined,
    };
    for (const key of HUB_ENV) {
        env[key] = isolated ? railEnvValue(code, chainEnv, key) : process.env[key];
    }
    return env;
}

// The installer publishes a regtest miner on the host loopback only, so a rail routed
// through a host address reaches its miner by <CODE>_REGTEST_MINER_URL (a container
// name on a shared docker network) instead.
function minerHost(code, host) {
    return process.env[code + '_REGTEST_MINER_URL'] || host;
}

function createRailGlobals(rail, nodeCreds) {
    const { coin, network, code, host, db } = rail;
    const nodeConnector = new BlockchainConnector(host, rail.ports.node, nodeCreds.user, nodeCreds.pass);
    return {
        COIN: coin,
        NETWORK: network,
        NETWORK_OBJECT: CryptoNetworks.getBitcoinJsNetwork(coin + '-' + network),
        COIN_CODE: code,
        nodeConnector,
        utxoTrackerConnector: new XChainUtxoTrackerConnector(host, rail.ports.tracker),
        encoderConnector: new XChainEncoderConnector(host, rail.ports.encoder, process.env[code + '_ENCODER_API_KEY'] || process.env.ENCODER_API_KEY || null),
        decoderConnector: new XChainDecoderConnector(host, rail.ports.decoder),
        indexerConnector: new XChainIndexerConnector(host, rail.ports.indexer, process.env[code + '_INDEXER_API_KEY'] || process.env.INDEXER_API_KEY || null),
        explorerConnector: new XChainExplorerConnector(host, rail.ports.explorer),
        indexerDatabase: new Database(db.host, db.port, db.name, db.user, db.pass),
        regtestMinerConnector: new RegtestMinerConnector(minerHost(code, host), rail.ports.miner,
            process.env[code + '_MINER_API_KEY'] || process.env.MINER_API_KEY || null, nodeConnector),
    };
}

// Build a rail for `coin` on `network`, discovering the node RPC + indexer DB
// credentials from the hub. Throws (never silently degrades) when the hub has no
// config for the coin: a rail built on guessed credentials would fail later, deep
// inside a broadcast, with an error that names neither the coin nor the cause.
async function createRail(coin, network = 'regtest', opts = {}) {
    const code = COIN_CODE_MAP[coin] || String(coin).toUpperCase().slice(0, 3);
    const host = process.env[code + '_SERVICE_HOST'] || opts.host || 'localhost';
    const isolated = stackIsIsolated();
    const ports = resolveRailPorts(code);

    const hub = new XChainHubConnector(XChainHubConnector.parseEndpoints());
    if (!(await hub.ping())) {
        const f = (hub.lastFailures || []).join(', ');
        throw new Error('[chainRail] hub unreachable, cannot discover ' + code + ' credentials' + (f ? ' [' + f + ']' : ''));
    }
    const cfg = await hub.getAllConfig();
    if (!cfg || !cfg[coin] || !cfg[coin][network])
        throw new Error('[chainRail] hub has no config for ' + coin + '/' + network);
    const svc = cfg[coin][network];
    const ix = svc['xchain-indexer'] || {};
    const chainEnv = readChainEnvFile(code);
    const nodeCreds = resolveNodeCreds(code, chainEnv, svc['node']);

    const dbHost = process.env.DATABASE_URL || '127.0.0.1';
    const dbPort = parseInt(process.env.DATABASE_PORT, 10) || 13306;

    // Wrong-DB guard, same rule parityBoot uses: the hub names per-coin databases
    // XChain_<CODE>_<Network>_<Service>, so a name that does not carry this coin's
    // code means stale config and every later wait would watch the wrong chain.
    // Checked on the RESOLVED name, not the hub's, so an env or .env.<code>
    // override is guarded too.
    const db = resolveIndexerDb(code, chainEnv, ix);
    if (!String(db.name || '').toUpperCase().includes(code))
        throw new Error('[chainRail] indexer DB "' + db.name + '" does not belong to ' + code);
    if (db.sources.pass !== 'hub')
        console.log('[chainRail] ' + code + ' indexer DB credential from ' + db.sources.pass +
                    ' (name from ' + db.sources.name + ', user from ' + db.sources.user + '), ' +
                    'overriding the hub\'s install-time copy');

    const rail = {
        coin, network, code,
        host,
        ports,
        db: { host: dbHost, port: dbPort, name: db.name, user: db.user, pass: db.pass },
        globals: null,
    };

    rail.globals = createRailGlobals(rail, nodeCreds);

    // Shared rails keep their one hub database. Isolated rails install their
    // target coordinates or clear them so helpers use this rail's indexer DB.
    rail.env = createRailEnv(coin, network, code, chainEnv, db, isolated);

    return rail;
}

// Reachability probe for the services the drill actually drives. Returns a list
// of human-readable failures (empty when the rail is usable), so a caller can
// SKIP on an unavailable venue instead of failing a run that never had a chance.
async function railFailures(rail) {
    const out = [];
    try { if (!(await rail.globals.utxoTrackerConnector.ping())) out.push('utxo-tracker'); }
    catch (e) { out.push('utxo-tracker (' + e.message + ')'); }
    try { if (!(await rail.globals.regtestMinerConnector.waitForReady(20000, 1000))) out.push('regtest-miner'); }
    catch (e) { out.push('regtest-miner (' + e.message + ')'); }
    try { if (!(await rail.globals.encoderConnector.ping())) out.push('encoder'); }
    catch (e) { out.push('encoder (' + e.message + ')'); }
    try { if (!(await rail.globals.indexerDatabase.ping())) out.push('indexer-db'); }
    catch (e) { out.push('indexer-db (' + e.message + ')'); }
    // The node RPC is checked HERE rather than left to fail mid-broadcast: every
    // action this rail sends goes out through nodeConnector.broadcastTx, and a 401
    // from a stale hub-stored password otherwise surfaces as "the sent tx didn't
    // appear in the blockchain", which names neither the port nor the cause.
    try { await rail.globals.nodeConnector.getNetworkInfo(); }
    catch (e) {
        out.push('node RPC ' + rail.host + ':' + rail.ports.node + ' (' + e.message +
                 '; set ' + rail.code + '_NODE_USER/' + rail.code + '_NODE_PASSWORD or keep .env.' +
                 String(rail.code).toLowerCase() + ' current)');
    }
    return out;
}

function purgeMemoizingHelpers() {
    for (const id of MEMOIZING_HELPERS) delete require.cache[id];
}

// Install a rail's globals + env, returning the previous values so they can be
// put back verbatim (including `undefined` for a name that was never set).
function enterRail(rail) {
    const saved = { globals: {}, env: {} };
    for (const k of RAIL_GLOBALS) saved.globals[k] = global[k];
    for (const k of RAIL_ENV) saved.env[k] = process.env[k];

    for (const k of RAIL_GLOBALS) global[k] = rail.globals[k];
    for (const k of RAIL_ENV) {
        if (rail.env[k] === undefined) delete process.env[k];
        else process.env[k] = String(rail.env[k]);
    }
    purgeMemoizingHelpers();
    return saved;
}

function exitRail(saved) {
    for (const k of RAIL_GLOBALS) global[k] = saved.globals[k];
    for (const k of RAIL_ENV) {
        if (saved.env[k] === undefined) delete process.env[k];
        else process.env[k] = saved.env[k];
    }
    purgeMemoizingHelpers();
}

// Run `fn` with `rail` installed. Always restores, including on throw, so one
// failing leg cannot leave the rest of the suite pointed at the wrong chain.
async function withRail(rail, fn) {
    const saved = enterRail(rail);
    try { return await fn(rail); }
    finally { exitRail(saved); }
}

// Capture the CURRENT globals as a rail, so the chain initialCheck bootstrapped
// can be re-entered by the same mechanism as any other.
function captureCurrentRail() {
    const globals = {};
    for (const k of RAIL_GLOBALS) globals[k] = global[k];
    const env = {};
    for (const k of RAIL_ENV) env[k] = process.env[k];
    return {
        coin: global.COIN, network: global.NETWORK, code: global.COIN_CODE,
        host: process.env.INDEXER_URL || 'localhost',
        ports: {
            indexer: parseInt(process.env.INDEXER_API_PORT, 10) || 3024,
            miner:   parseInt(process.env.REGTEST_MINER_API_PORT, 10) || 3025,
        },
        db: {
            host: process.env.DATABASE_URL || '127.0.0.1',
            port: parseInt(process.env.DATABASE_PORT, 10) || 13306,
            name: process.env.INDEXER_DB_NAME,
            user: process.env.INDEXER_DB_USER,
            pass: process.env.INDEXER_DB_PASS,
        },
        globals, env,
    };
}

module.exports = {
    COIN_CODE_MAP,
    DEFAULT_PORTS,
    resolveNodeConfigSidecar,
    reconcileVenueDbCredential,
    createRail,
    createRailGlobals,
    railFailures,
    withRail,
    enterRail,
    exitRail,
    captureCurrentRail,
};
