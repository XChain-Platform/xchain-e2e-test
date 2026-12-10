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
 * E2E test helper: Multi-Validator Hub Harness
 *
 * Spins up N XChainHub instances in-process, each with its own:
 *   - MariaDB hub DB (auto-bootstrapped via hub.start())
 *   - Ed25519 signing keypair
 *   - P2P_PORT + cross-referenced SEED_NODES
 *
 * Used to drive real PBFT consensus across multiple validators in tests:
 *   ATTEST_PROPOSE -> ATTEST_PREPARE -> ATTEST_COMMIT -> on-chain
 *   ATTEST v1 (response) published by the leader -> indexer callback.
 *
 * Unlike MockAttestationValidator (which signs in-process but bypasses
 * the hub entirely), this harness exercises the full validator pipeline.
 *
 * Spec: the external attestation framework design, Phase 3.
 *
 ********************************************************************/

'use strict';

const path = require('path');
const fs   = require('fs');
const net  = require('net');
const mariadb = require('mariadb');
const { applyCapturedArmHeights } = require('./anchorArmHeight');

// Locate the xchain-hub package. Lives adjacent in the monorepo
// (host-process dev), under xchain-node's modules/, or staged into the
// e2e build context by LIBRARY_BUNDLES (in-container at /XChainE2ETest/
// xchain-hub/). Try a few well-known locations or accept an explicit override.
function internalResolveHubFile(rel){
    const candidates = [
        process.env.XCHAIN_HUB_PATH && path.join(process.env.XCHAIN_HUB_PATH, rel),
        path.resolve(__dirname, '../../xchain-hub', rel),                          // bundled into e2e image
        path.resolve(__dirname, '../../../xchain-hub', rel),                       // monorepo dev
        path.resolve(__dirname, '../../../../xchain-hub', rel),                    // xchain-node layout
        path.resolve(__dirname, '../../../../../modules/xchain-hub', rel)          // installed via xchain-node
    ].filter(Boolean);
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    throw new Error(
        'MultiValidatorHub: cannot resolve xchain-hub source. Set XCHAIN_HUB_PATH ' +
        'to the xchain-hub directory or place xchain-hub adjacent to xchain-e2e-test. ' +
        'Tried: ' + candidates.join(', ')
    );
}

function internalLoadHubModule(rel){
    return require(internalResolveHubFile(rel));
}

const XChainHub        = internalLoadHubModule('src/XChainHub.js');
const ValidatorIdentity = internalLoadHubModule('src/validators/identity.js');

// The signing members of the rail-seeded ROLLCALL federation, as rollcallHelper's
// roster lists the keys the seed tool stakes (test/tools/rollcall_seed_federation.test.js).
// A seeded federation run (E2E_REQUIRE_FEDERATION=1 with the rail's federation
// mnemonic set) must sign with those keys, or every in-process hub runs as an
// observer and refuses to co-sign. Each identity is built through the hub's own
// ValidatorIdentity and must agree with the roster's independently derived pubkey,
// so a drift between the two derivations fails here instead of as a silent absence.
// Explicit identities win; a mesh larger than the signing roster keeps generated keys.
function internalResolvePresetIdentities(opts, env, rosterFn) {
    if (opts.identities) return opts.identities;
    if (env.E2E_REQUIRE_FEDERATION !== '1' || !env.XC_ROLLCALL_FEDERATION_MNEMONIC) return null;
    const roster = (rosterFn || internalSeededSigningRoster)();
    if (opts.count > roster.length) return null;
    return roster.slice(0, opts.count).map((member) => {
        const pubkeyHex = new ValidatorIdentity(member.seed).getPubkeyHex().toLowerCase();
        if (pubkeyHex !== member.pubkey) {
            throw new Error('MultiValidatorHub: hub identity for roster member ' + member.index +
                ' derives ' + pubkeyHex + ' but the seeded federation staked ' + member.pubkey);
        }
        return { pubkeyHex, privkeyHex: member.seed };
    });
}

// Required lazily: rollcallHelper reaches sibling repos, and most hub meshes never need it.
function internalSeededSigningRoster() {
    const rollcall = require('./rollcallHelper');
    return rollcall.federationRoster().filter((member) => member.index !== rollcall.IDLE_SEED_INDEX);
}

// Check whether a TCP port is free. Used for picking unused P2P ports
// at startup so concurrent test runs don't collide.
function internalPortFree(port) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        srv.once('listening', () => srv.close(() => resolve(true)));
        srv.listen(port, '127.0.0.1');
    });
}

// The kernel's ephemeral port range, i.e. the ports it hands out to OUTBOUND
// connections. Linux publishes it; elsewhere fall back to the common default.
function internalEphemeralRange() {
    try {
        const [lo, hi] = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
            .trim().split(/\s+/).map(Number);
        if (Number.isInteger(lo) && Number.isInteger(hi) && lo < hi) return { lo, hi };
    } catch (internal) { /* not Linux, or a locked-down /proc */ }
    return { lo: 32768, hi: 60999 };
}

// Probe upward from `base` for `count` free P2P ports, NEVER handing back one
// inside the ephemeral range.
//
// A port in that range is free when probed and taken a moment later by an
// outbound socket some other part of the run opened - a hub dialling a peer, an
// axios call to the indexer - and the hub then dies on `listen EADDRINUSE`. The
// suites hard-code their own basePort and several sit above 32768, so this was a
// timing lottery that only shows up in a long serial run: multiHubOracle
// (basePort 33000) lost it on 33002 on 2026-08-09 while passing solo.
// multiHubConsensusN10 already documents the hazard on its own basePort choice;
// enforcing it here covers every suite instead of the ones that remembered.
//
// A base inside the range jumps ABOVE it rather than below: below is where the
// suites' own hand-assigned bases live, and landing on one of those would trade
// a rare kernel collision for a certain harness collision.
async function internalPickFreePorts(count, base) {
    const eph = internalEphemeralRange();
    const start = (base >= eph.lo && base <= eph.hi) ? eph.hi + 1 : base;
    let p = start;
    const picked = [];
    // Budget probes, not port numbers: a base just under the range walks into it
    // and gets bounced above, and a window measured in port numbers would then
    // read as exhausted after a single skip.
    for (let tries = 0; picked.length < count && tries < 1000 && p < 65535; tries++) {
        if (p >= eph.lo && p <= eph.hi) { p = eph.hi + 1; continue; }
        if (await internalPortFree(p)) picked.push(p);
        p++;
    }
    if (picked.length < count) throw new Error('MultiValidatorHub: not enough free ports near ' + start);
    return picked;
}

// The BTC indexer URL the mesh's hubs read (capability snapshots, chain tip, pending polls).
//
// A VENUE NEVER FALLS BACK TO THE STANDING INDEXER. Without a venue the precedence is the
// harness's historical one: `opts.btcIndexerApiUrl`, then env BTC_INDEXER_API_URL, then
// `http://INDEXER_URL:INDEXER_API_PORT`. On a rail host that last pair names the STANDING
// BTC indexer, whose real capability set seats none of a test mesh's generated keys, so a
// mesh that meant to read its own stub runs its hubs as observers and a federated round
// that is green in CI reads red there (policy off-rail file: 20/2 with the rail `.env`,
// 22/0 with it masked, 2026-09-17). A caller that names `opts.venue` owns its indexer and
// must pass that URL; this refuses rather than silently reading the standing one.
function internalResolveMeshBtcIndexerUrl(opts, env) {
    const o = opts || {};
    const e = env || {};
    if (o.venue) {
        if (!o.btcIndexerApiUrl) {
            throw new Error('MultiValidatorHub: venue ' + o.venue + ' passed no btcIndexerApiUrl. A venue ' +
                'must name its own indexer; the env fallback would read the standing indexer (' +
                (e.BTC_INDEXER_API_URL || ('http://' + (e.INDEXER_URL || 'localhost') + ':' + (e.INDEXER_API_PORT || '12001'))) + ').');
        }
        return String(o.btcIndexerApiUrl);
    }
    return o.btcIndexerApiUrl
        || e.BTC_INDEXER_API_URL
        || ('http://' + (e.INDEXER_URL || 'localhost') + ':' + (e.INDEXER_API_PORT || '12001'));
}

// Promise.race with a tagged-error timeout. The slow path (a hub close
// that gets stuck on a peer drain) gets bounded so the test harness
// can finish teardown deterministically.
function internalWithTimeout(promise, ms, label){
    return Promise.race([
        promise,
        new Promise((internal, reject) => setTimeout(() => reject(new Error('timeout ' + (label || '') + ' after ' + ms + 'ms')), ms))
    ]);
}

class MultiValidatorHub {

    /**
     * @param opts.count                number of hub instances (>= 1, typically 3)
     * @param opts.dbHost / dbPort      MariaDB connection (defaults from env: HUB_DB_HOST/PORT)
     * @param opts.dbUser / dbPass      MariaDB credentials (defaults from env: HUB_DB_USER/PASS)
     * @param opts.dbNamePrefix         per-hub DB name prefix (defaults to 'XChain_BTC_Regtest_MVH_'+pid)
     * @param opts.basePort             starting P2P port to probe (defaults to 28000)
     * @param opts.btcIndexerApiUrl     URL the hubs poll for pending requests
     *                                  (defaults from env: BTC_INDEXER_API_URL -> http://INDEXER_URL:INDEXER_API_PORT)
     * @param opts.venue                name of the caller's own indexer venue; when set,
     *                                  btcIndexerApiUrl is REQUIRED and the env is never read
     * @param opts.oracleEpochStart    ORACLE_EPOCH_START required by the hub even when oracle isn't started
     */
    constructor(opts) {
        opts = opts || {};
        applyCapturedArmHeights();
        this.count         = opts.count || 3;
        this.dbHost        = opts.dbHost || process.env.HUB_DB_HOST || process.env.DATABASE_URL || 'mariadb';
        this.dbPort        = opts.dbPort || process.env.HUB_DB_PORT || process.env.DATABASE_PORT || 3306;
        this.dbUser        = opts.dbUser || process.env.HUB_DB_USER;
        this.dbPass        = opts.dbPass || process.env.HUB_DB_PASS;
        this.dbNamePrefix  = opts.dbNamePrefix || ('XChain_BTC_Regtest_MVH_' + process.pid + '_');
        this.basePort      = opts.basePort || 28000;
        // `opts.venue` names a caller that serves its own indexer; see _resolveMeshBtcIndexerUrl.
        this.venue = opts.venue || null;
        this.btcIndexerApiUrl = internalResolveMeshBtcIndexerUrl(opts, process.env);
        this.oracleEpochStart = opts.oracleEpochStart || Date.now() - 60_000;

        // Subsystem toggles. Attestation is the historical default (the harness was
        // built attestation-first); a DEX-federation run flips startCrossChain on and
        // can skip attestation to stay lean. At least one must be on to be useful.
        this.startAttestationSubsystem = opts.startAttestation !== false;
        this.startCrossChainSubsystem  = opts.startCrossChain === true;
        // Consensus-subsystem toggles. Off by default so attestation-only and
        // DEX runs stay lean; opt in to drive the oracle price round, cross-chain reorg
        // handler, or on-chain governance through the same in-process mesh. Each maps
        // 1:1 onto the hub's own start method and follows the canonical boot order from
        // api.js (oracle -> crossChain -> reorgHandler -> governance -> attestation), so
        // governance is live before startAttestation wires its proposal:finalized
        // hot-reload hook (that hook no-ops when governance is absent).
        this.startOracleSubsystem       = opts.startOracle === true;
        this.startReorgHandlerSubsystem = opts.startReorgHandler === true;
        this.startGovernanceSubsystem   = opts.startGovernance === true;
        // Capability registry (self-tests + indexer stake poll + qualification). Opt-in
        // because it needs a config path and polls the indexer; `capabilitiesConfig` is
        // the JSON path passed straight to hub.startCapabilities() (null uses defaults).
        this.startCapabilitiesSubsystem = opts.startCapabilities === true;
        this.capabilitiesConfigPath     = opts.capabilitiesConfig || null;

        // Hub construction seam. Defaults to the real XChainHub; a unit test can inject
        // a fake factory to assert the start-orchestration order without a live MariaDB.
        // Signature matches the XChainHub constructor:
        //   (dbHost, dbPort, dbName, dbUser, dbPass, p2pConfig) -> hub
        this.hubFactory = opts.hubFactory
            || ((dbHost, dbPort, dbName, dbUser, dbPass, p2pConfig) =>
                    new XChainHub(dbHost, dbPort, dbName, dbUser, dbPass, p2pConfig));
        // Per-coin cross-chain indexer URLs the DEX engine polls for the offer book.
        // { LTC: '<url>', DOGE: '<url>', BTC: '<url>' } wired onto each hub's engine
        // AFTER startCrossChain (the engine reads indexers at construction, so we
        // overwrite the resolved map post-start). Absent means the engine idles with no matching.
        this.crossChainIndexerUrls = opts.crossChainIndexerUrls || null;

        // Pre-supplied validator identities (`[{pubkeyHex, privkeyHex}, ...]`). When given,
        // the harness uses these instead of generating fresh keypairs. This is required for a
        // live on-chain proof where the hubs' signing keys MUST equal the pubkeys staked on BTC.
        // Length must be >= count (extras ignored). A seeded federation run with none given
        // takes the seeded signing roster (_resolvePresetIdentities).
        this.presetIdentities = internalResolvePresetIdentities({ identities: opts.identities, count: this.count },
            process.env);

        // Full-node tier (NODEPROOF). When `fullnode` is set, each hub receives it as
        // its p2pConfig.FULLNODE block (REWARD_SHARE, GENESIS_VERIFIERS, challenge
        // cadence/depth). `coinRpcUrls[i]` supplies hub i's BTC full-node RPC; a
        // null/absent entry models a LIGHT validator (no coin node, cannot answer the
        // possession challenge). Absent means the FullNodeChallengeRound stays dormant.
        this.fullnode    = opts.fullnode || null;
        this.coinRpcUrls = opts.coinRpcUrls || null;

        // Extra p2pConfig keys merged into every hub's config (last-wins). Lets a
        // suite tighten subsystem timing (e.g. ATTESTATION_POLL_MS,
        // ATTESTATION_ROUND_TIMEOUT_MS for the outage/rotation drills) without
        // widening the constructor per knob.
        this.extraP2pConfig = opts.extraP2pConfig || null;
        // Per-hub p2pConfig keys: `(index) => object`, merged after extraP2pConfig, for
        // settings that must differ per hub (a private data directory or spend log).
        this.perHubP2pConfig = typeof opts.perHubP2pConfig === 'function' ? opts.perHubP2pConfig : null;

        // Per-IP inbound connection cap. In-process meshes put every validator on
        // 127.0.0.1, so PeerManager's production default (3) throttles the mesh at
        // N>4 (symptom: 1 sig, no quorum). Bake a sane default that scales with the
        // mesh size instead of requiring callers to export P2P_MAX_CONNECTIONS_PER_IP;
        // opts and env still override for scale runs.
        this.p2pMaxConnectionsPerIp =
            opts.p2pMaxConnectionsPerIp
            || (parseInt(process.env.P2P_MAX_CONNECTIONS_PER_IP, 10) > 0
                    ? parseInt(process.env.P2P_MAX_CONNECTIONS_PER_IP, 10)
                    : null)
            || Math.max(64, this.count * 4);

        this.hubs         = [];
        this.identities   = [];    // [{pubkeyHex, privkeyHex}]
        this.dbNames      = [];
        this.ports        = [];
    }

    // Stand up `count` hubs. Idempotent: re-calling reuses the existing instances.
    async start(){
        if (this.hubs.length > 0) return;

        if (!this.dbUser || !this.dbPass) {
            throw new Error('MultiValidatorHub: HUB_DB_USER and HUB_DB_PASS must be set');
        }

        if (this.presetIdentities && this.presetIdentities.length < this.count) {
            throw new Error('MultiValidatorHub: identities provided (' + this.presetIdentities.length + ') < count (' + this.count + ')');
        }

        // Keypairs, ports, and DB names are resolved up front so SEED_NODES can
        // cross-reference before any hub starts.
        for (let i = 0; i < this.count; i++) {
            this.identities.push(this.presetIdentities
                ? { pubkeyHex: this.presetIdentities[i].pubkeyHex, privkeyHex: this.presetIdentities[i].privkeyHex }
                : ValidatorIdentity.generate());
            this.dbNames.push(this.dbNamePrefix + i);
        }
        this.ports = await internalPickFreePorts(this.count, this.basePort);

        // The hub's resolveBtcIndexerUrl() reads process.env.BTC_INDEXER_API_URL
        // on every 15s poll (not just at start). Set it for the lifetime of the
        // harness and restore once on stop(); otherwise polls after start()
        // return undefined and the hubs silently never see pending requests.
        this['_savedIndexerUrl'] = process.env.BTC_INDEXER_API_URL;
        process.env.BTC_INDEXER_API_URL = this.btcIndexerApiUrl;

        // Sequential start so logs interleave cleanly and DB creation doesn't race.
        for (let i = 0; i < this.count; i++) {
            const port  = this.ports[i];
            const peers = this.ports
                .map((p, j) => j === i ? null : ('127.0.0.1:' + p))
                .filter(Boolean);
            const p2pConfig = {
                P2P_PORT:               port,
                P2P_HOST:               '127.0.0.1',
                SEED_NODES:             peers,
                P2P_VALIDATOR_ADDR:     '127.0.0.1:' + port,
                SIGNING_PRIVKEY_HEX:    this.identities[i].privkeyHex,
                REQUIRE_SIGNATURES:     true,
                P2P_HEARTBEAT_INTERVAL: 15000,
                P2P_RECONNECT_BASE:     2000,
                P2P_RECONNECT_MAX:      60000,
                P2P_MSG_DEDUP_TTL:      60000,
                P2P_MAX_PAYLOAD:        1048576,
                // Baked per-IP cap default (see constructor): all validators share
                // 127.0.0.1 in-process, so the production default (3) starves N>4 meshes.
                P2P_MAX_CONNECTIONS_PER_IP: this.p2pMaxConnectionsPerIp,
                // Names the deployment network for consensus gating + canonical
                // derivation (e.g. NODEPROOF's challenge_id binds NETWORK). MUST
                // match the indexers this hub federates with, or signatures over
                // network-bound canonicals fail to verify.
                HUB_NETWORK:            (process.env.NETWORK || 'regtest'),
                ORACLE_EPOCH_START:     this.oracleEpochStart,
                // Long poll so the engine's auto-discovery timer never races the
                // test's manual discoverAndMatch() triggers. Rounds are driven
                // deterministically, not on a 15s wall clock.
                XDEX_POLL_MS:           600000,
                // Pin the DEX give-side escrow confirmation floor to 1 for in-process
                // regtest venues. Hub 2e37969 raised the unset default to per-coin
                // depths (BTC 6 / LTC 12 / DOGE 60); these tests were written against
                // the prior flat-1 default and would otherwise stall at match time.
                // A drill that needs real depths overrides via extraP2pConfig below.
                XDEX_MIN_CONFIRMATIONS: '1',
            };

            if (this.extraP2pConfig) Object.assign(p2pConfig, this.extraP2pConfig);
            if (this.perHubP2pConfig) Object.assign(p2pConfig, this.perHubP2pConfig(i));

            // Full-node tier: inject the FULLNODE block + this hub's coin RPC (per
            // index). A hub with no coinRpcUrls entry is a light validator.
            if (this.fullnode) {
                p2pConfig.FULLNODE = Object.assign({}, this.fullnode);
                if (this.coinRpcUrls && this.coinRpcUrls[i]) p2pConfig.FULLNODE.BTC_RPC = this.coinRpcUrls[i];
            }

            const hub = this.hubFactory(
                this.dbHost, this.dbPort, this.dbNames[i],
                this.dbUser, this.dbPass,
                p2pConfig
            );
            await hub.start();
            await hub.startP2P();
            await hub.startConsensus();
            // Consensus subsystems, opt-in, in canonical api.js boot order.
            // Oracle stands up first so its slash/reward wiring exists before the other
            // rounds; governance goes up before attestation so the attestation
            // hot-reload hook can bind to governance's proposal:finalized event.
            if(this.startOracleSubsystem){
                await hub.startOracle();
            }
            if(this.startCrossChainSubsystem){
                await hub.startCrossChain();
                // The engine resolved its (empty) per-coin indexer map at construction;
                // point it at the offer-book mock now. The byzantine test repoints one
                // hub's map to a divergent book after start().
                if(this.crossChainIndexerUrls){
                    const dex = hub.getCrossChainDex && hub.getCrossChainDex();
                    if(dex && dex.indexers){
                        for(const coin of Object.keys(this.crossChainIndexerUrls)){
                            dex.indexers[coin] = { url: this.crossChainIndexerUrls[coin], key: '' };
                        }
                    }
                }
            }
            if(this.startReorgHandlerSubsystem){
                await hub.startReorgHandler();
            }
            if(this.startGovernanceSubsystem){
                await hub.startGovernance();
            }
            if(this.startAttestationSubsystem){
                await hub.startAttestation();
            }
            if(this.startCapabilitiesSubsystem){
                await hub.startCapabilities(this.capabilitiesConfigPath);
            }
            this.hubs.push(hub);
        }

        // Mutual validator registration. Each hub maintains its own per-hub
        // `validators` table (consulted by PeerManager for sig verification +
        // by Consensus for leader rotation); without registration each hub
        // drops every signed message from its peers with "Invalid signature".
        // Production deployments bootstrap this via the registervalidator
        // JSON-RPC; in-process we call it directly.
        for (let i = 0; i < this.hubs.length; i++) {
            for (let j = 0; j < this.hubs.length; j++) {
                await this.hubs[i].registerValidator(
                    this.identities[j].pubkeyHex,
                    '127.0.0.1:' + this.ports[j]
                );
            }
        }
    }

    // Validator pubkeys (hex), in hub index order.
    getPubkeys(){ return this.identities.map(id => id.pubkeyHex); }

    // CrossChainDexEngine instances, in hub index order (null per hub when the
    // DEX subsystem wasn't started). Used by DEX-federation tests to drive rounds.
    getCrossChainDexes(){ return this.hubs.map(h => (h.getCrossChainDex && h.getCrossChainDex()) || null); }

    // OracleRound instances, in hub index order (null per hub when the oracle
    // subsystem wasn't started via startOracle: true). L2 oracle/determinism tests
    // drive rounds through these.
    getOracles(){ return this.hubs.map(h => (h.getOracle && h.getOracle()) || null); }

    // Governance instances, in hub index order (null per hub when startGovernance
    // wasn't set). No getter on the hub, so read the public field directly.
    getGovernances(){ return this.hubs.map(h => h.governance || null); }

    // ReorgHandler instances, in hub index order (null per hub when
    // startReorgHandler wasn't set).
    getReorgHandlers(){ return this.hubs.map(h => h.reorgHandler || null); }

    // Hub startup is deliberately sequential, so NODEPROOF poll timers otherwise
    // retain the seconds-wide phase offsets from database bootstrap. Stop every
    // poller before restarting any of them so the in-process drill observes each
    // challenge epoch as one mesh instead of dropping an early peer answer.
    async synchronizeNodeProofPollers(){
        const pollers = this.hubs
            .map(hub => hub.getFullNodeChallenge && hub.getFullNodeChallenge())
            .filter(Boolean);
        await Promise.all(pollers.map(poller => poller.stop()));
        await Promise.all(pollers.map(poller => poller.start()));
    }

    // Wire a broadcast hook into each hub's AttestationPublisher. Only the
    // round leader actually invokes it (others no-op per request), so a
    // single shared hook is safe. `fn(wirePayload, event)` should return
    // `{ txid }`.
    setBroadcastHook(fn){
        for (const hub of this.hubs) {
            const publisher = hub.getAttestationPublisher && hub.getAttestationPublisher();
            if (publisher && typeof publisher.setBroadcastHook === 'function') {
                publisher.setBroadcastHook(fn);
            }
        }
    }

    // Wire a broadcast hook into each hub's FullNodeChallengeRound (NODEPROOF
    // verdict publisher). Only the elected leader invokes it per epoch, so a
    // single shared funded publisher address is safe. `fn(wirePayload)` returns
    // `{ txid }`.
    setNodeProofBroadcastHook(fn){
        for (const hub of this.hubs) {
            const eng = hub.getFullNodeChallenge && hub.getFullNodeChallenge();
            if (eng && typeof eng.setBroadcastHook === 'function') eng.setBroadcastHook(fn);
        }
    }

    // Stop all hubs + their timers; close DB connections. Idempotent.
    //
    // The hubs' PeerManager.stop() awaits httpServer.close(), which waits for
    // all WebSocket connections to fully drain. With N cross-connected hubs
    // shutting down in sequence, each one's stop() can block waiting for
    // peers that are themselves waiting: a classic coordinated-shutdown
    // race. Mitigations:
    //   1. Force-close WS connections + destroy the httpServer's sockets
    //      BEFORE calling peerManager.stop(), so close() doesn't wait.
    //   2. Race every step with a per-step timeout, defensive in case
    //      the hub's close path still hangs on something else.
    async stop(){
        for (const hub of this.hubs) {
            try {
                await internalWithTimeout(this['_stopOne'](hub), 10000, 'hub.stop');
            } catch (e) {
                console.warn('MultiValidatorHub: stop error:', e);
            }
        }
        this.hubs = [];

        // Restore process.env.BTC_INDEXER_API_URL to whatever the host test
        // process had before start(), keeping the harness hermetic.
        if (this['_savedIndexerUrl'] === undefined) delete process.env.BTC_INDEXER_API_URL;
        else                                      process.env.BTC_INDEXER_API_URL = this['_savedIndexerUrl'];
        this['_savedIndexerUrl'] = undefined;
    }

    async ['_stopOne'](hub){
        // Stop subsystems whose poll timers + message handlers reference peerManager
        // before the WS force-close, to avoid callbacks firing after the socket is gone.
        if (hub.getCrossChainDex && hub.getCrossChainDex() && typeof hub.getCrossChainDex().stop === 'function') await internalWithTimeout(hub.getCrossChainDex().stop(), 3000, 'crossChainDex.stop');

        if (hub.attestationSpotChecker && typeof hub.attestationSpotChecker.stop === 'function') await internalWithTimeout(hub.attestationSpotChecker.stop(), 3000, 'attestationSpotChecker.stop');
        if (hub.attestationRound       && typeof hub.attestationRound.stop       === 'function') await internalWithTimeout(hub.attestationRound.stop(),       3000, 'attestationRound.stop');
        if (hub.attestationConsensus   && typeof hub.attestationConsensus.stop   === 'function') await internalWithTimeout(hub.attestationConsensus.stop(),   3000, 'attestationConsensus.stop');
        if (hub.attestationPublisher   && typeof hub.attestationPublisher.stop   === 'function') await internalWithTimeout(hub.attestationPublisher.stop(),   3000, 'attestationPublisher.stop');
        if (hub.getFullNodeChallenge   && hub.getFullNodeChallenge() && typeof hub.getFullNodeChallenge().stop === 'function') await internalWithTimeout(hub.getFullNodeChallenge().stop(), 3000, 'fullNodeChallenge.stop');

        // Force-close WS connections before peerManager.stop() so httpServer.close()
        // doesn't block waiting for a graceful drain.
        const pm = hub.peerManager;
        if (pm) {
            try {
                for (const [, peer] of pm.peers) {
                    if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
                    if (peer.ws) { try { peer.ws.terminate(); } catch {} }
                }
                if (pm.wss) {
                    pm.wss.clients.forEach(ws => { try { ws.terminate(); } catch {} });
                }
                if (pm.httpServer && typeof pm.httpServer.closeAllConnections === 'function') {
                    pm.httpServer.closeAllConnections();
                }
            } catch (e) {
                console.warn('MultiValidatorHub: force-close peers failed:', e);
            }
        }

        await internalWithTimeout(hub.close(), 5000, 'hub.close');
    }

    // Drop the per-hub MariaDB databases. Call after stop() to clean up
    // a hermetic test run.
    async dropDatabases(){
        const pool = mariadb.createPool({
            host: this.dbHost, port: this.dbPort,
            user: this.dbUser, password: this.dbPass,
            connectionLimit: 1
        });
        try {
            for (const name of this.dbNames) {
                try { await pool.query('DROP DATABASE IF EXISTS `' + name + '`'); }
                catch (e) { console.warn('MultiValidatorHub: drop ' + name + ' failed:', e); }
            }
        } finally {
            try { await pool.end(); } catch {}
        }
    }
}

// pickFreePorts / ephemeralRange are exported for the port-allocation unit test
// only: the rule they encode (never hand back an ephemeral port) is invisible in
// a passing integration run and only shows itself as a rare EADDRINUSE, so it is
// pinned directly (test/unit/helpers/multiValidatorHubPorts.test.js).
module.exports = { MultiValidatorHub, ValidatorIdentity, loadHubModule: internalLoadHubModule, resolveHubFile: internalResolveHubFile,
    pickFreePorts: internalPickFreePorts, ephemeralRange: internalEphemeralRange, resolveMeshBtcIndexerUrl: internalResolveMeshBtcIndexerUrl,
    resolvePresetIdentities: internalResolvePresetIdentities };
