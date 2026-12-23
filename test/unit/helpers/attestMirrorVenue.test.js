'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The attest-mirror venue's composition layer, pinned.
//
// Five hub processes, two indexer processes and seven databases is the most
// expensive venue in this suite, so it is exactly the venue whose wiring cannot
// be checked by booting it and looking. Every mistake pinned here is one that
// costs a full boot to discover and reads as something else when it happens:
// a mirror pointed at the hub's own authoritative database looks like a
// replication bug, two indexers following one hub looks like a passing
// dissemination test, and an API port that collides with a P2P port looks like
// a flaky venue.
//
// Nothing here opens a socket, spawns a process or touches a database, apart
// from the port test, which needs the kernel to say what is free.

const assert = require('assert')
const net    = require('net')
const {
    assignFollowedHubs,
    planPorts,
    portCount,
    buildHubEnv,
    buildIndexerEnv,
    pickOutsideIndexer,
    assertTimingInvariants,
    resolveWindowKeying,
    assertLlmAvailable,
    llmProbes,
    hubCredentialEnv,
    resolveWindowKeyingFrom,
    resolveDecoderCredential,
    HUB_CONFIG_REDACTION,
    coinCode,
    mergeIndexerExtraEnv,
    DEFAULT_HUB_COUNT,
    DEFAULT_INDEXER_COUNT,
    DEFAULT_FORWARD_S,
    DEFAULT_BATCH_WINDOW_S,
    DEFAULT_GRACE_S,
    GOSSIP_HOP_BUDGET_S,
    WINDOW_KEY_SIGNED,
    WINDOW_KEY_WALL_CLOCK,
    DB_PREFIX
} = require('../../helpers/attestMirrorVenue')
const { pickFreePorts, ephemeralRange } = require('../../helpers/multiValidatorHubHelper')

// A stand-in database handle. Never a real credential: the composition layer
// takes its connection details as arguments precisely so it can be driven with
// values like these.
const DB = { host: '127.0.0.1', port: '13307', user: 'root', pass: 'not-a-real-password' }

function hubSpec(over){
    return Object.assign({
        db: DB,
        dbName: 'XChain_AM_t_Hub0',
        apiPort: 41000,
        p2pPort: 41005,
        proxyPort: 41010,
        seedNodes: ['127.0.0.1:41011', '127.0.0.1:41012'],
        privkeyHex: 'ab'.repeat(32),
        network: 'regtest',
        hubCount: 5,
        oracleEpochStart: 1700000000000,
        btcIndexerApiUrl: 'http://localhost:3024',
        capabilityConfigPath: '/tmp/x/capabilities.json',
        forwardS: DEFAULT_FORWARD_S,
        batchWindowS: 30
    }, over || {})
}

function indexerSpec(over){
    return Object.assign({
        coin: 'BTC',
        network: 'regtest',
        apiPort: 41020,
        indexerDbName: 'XChain_AM_t_Ixr0',
        mirrorDbName:  'XChain_AM_t_Mirror0',
        hubApiUrl: 'http://127.0.0.1:41000',
        db: DB,
        decoder: { host: '127.0.0.1', port: 13306, name: 'XChain_BTC_Regtest_Decoder', user: 'dec', pass: 'not-a-real-password' },
        graces: { attestResponse: 0, price: 0, oracle: 0 }
    }, over || {})
}

describe('attestMirrorVenue: followed-hub assignment', function () {

    it('gives two indexers the two ENDS of a five-hub federation', () => {
        assert.deepStrictEqual(assignFollowedHubs(5, 2), [0, 4])
    })

    it('never gives two indexers the same hub, at any size it accepts', () => {
        for (let hubs = 1; hubs <= 9; hubs++) {
            for (let ixs = 1; ixs <= hubs; ixs++) {
                const followed = assignFollowedHubs(hubs, ixs)
                assert.strictEqual(followed.length, ixs)
                assert.strictEqual(new Set(followed).size, ixs,
                    hubs + ' hubs / ' + ixs + ' indexers collided: ' + followed.join(','))
                for (const h of followed) assert.ok(h >= 0 && h < hubs, 'hub index out of range: ' + h)
            }
        }
    })

    it('refuses more indexers than hubs rather than doubling them up', () => {
        // Two indexers on ONE hub is a venue that cannot ask the dissemination
        // question at all, and it would look exactly like a venue that can.
        assert.throws(() => assignFollowedHubs(2, 3), /cannot each follow a distinct hub/)
    })

    it('refuses a degenerate size', () => {
        assert.throws(() => assignFollowedHubs(0, 1), /must both be >= 1/)
        assert.throws(() => assignFollowedHubs(3, 0), /must both be >= 1/)
    })
})

describe('attestMirrorVenue: port planning', function () {
    this.timeout(20000)

    it('asks for three ports per hub plus one per indexer', () => {
        assert.strictEqual(portCount(5, 2), 17)
        assert.strictEqual(portCount(DEFAULT_HUB_COUNT, DEFAULT_INDEXER_COUNT), 17)
    })

    it('partitions one distinct list into four non-overlapping roles', () => {
        const ports = Array.from({ length: 17 }, (internal, i) => 41000 + i)
        const plan  = planPorts(ports, 5, 2)
        assert.strictEqual(plan.hubApi.length, 5)
        assert.strictEqual(plan.p2p.length, 5)
        assert.strictEqual(plan.p2pProxy.length, 5)
        assert.strictEqual(plan.indexerApi.length, 2)
        const all = [].concat(plan.hubApi, plan.p2p, plan.p2pProxy, plan.indexerApi)
        assert.strictEqual(all.length, 17)
        assert.strictEqual(new Set(all).size, 17, 'a port was handed to two roles: ' + all.join(','))
    })

    it('refuses a list that already contains a duplicate', () => {
        // The failure this guards is silent at plan time and surfaces as one hub
        // dying on listen EADDRINUSE minutes later.
        const dupes = Array.from({ length: 17 }, (internal, i) => 41000 + i)
        dupes[9] = dupes[3]
        assert.throws(() => planPorts(dupes, 5, 2), /duplicates/)
    })

    it('refuses a list that is too short instead of returning empty roles', () => {
        assert.throws(() => planPorts([41000, 41001], 5, 2), /need 17 ports/)
    })

    it('plans a collision-free venue out of really allocated ports', async () => {
        const eph  = ephemeralRange()
        const plan = planPorts(await pickFreePorts(portCount(5, 2), 41000), 5, 2)
        const all  = [].concat(plan.hubApi, plan.p2p, plan.p2pProxy, plan.indexerApi)
        assert.strictEqual(new Set(all).size, all.length)
        for (const p of all)
            assert.ok(p < eph.lo || p > eph.hi, 'venue was handed ephemeral port ' + p)
    })

    it('walks past a port something else is already holding', async () => {
        const [base] = await pickFreePorts(1, ephemeralRange().hi + 1)
        const blocker = net.createServer()
        await new Promise(r => blocker.listen(base, '127.0.0.1', r))
        try {
            const plan = planPorts(await pickFreePorts(portCount(2, 1), base), 2, 1)
            const all  = [].concat(plan.hubApi, plan.p2p, plan.p2pProxy, plan.indexerApi)
            assert.ok(!all.includes(base), 'planned onto the occupied port ' + base)
        } finally {
            await new Promise(r => blocker.close(r))
        }
    })
})

describe('attestMirrorVenue: the per-slot probe base (concurrent venues)', function () {
    this.timeout(20000)

    const { AttestMirrorVenue, resolveVenueBasePort, DEFAULT_VENUE_BASE_PORT, VENUE_BASE_PORT_ENV,
        RUNNER_SLOT_ENV } =
        require('../../helpers/attestMirrorVenue')

    // The three bases a three-slot run derives, 100 apart, which is the layout the
    // venue has to land inside for the slots to stay out of each other's way.
    const SLOT_BASES = [63400, 63500, 63600]
    const SLOT_WIDTH = 100

    let saved
    beforeEach(() => { saved = process.env[VENUE_BASE_PORT_ENV]; delete process.env[VENUE_BASE_PORT_ENV] })
    afterEach(() => {
        if (saved === undefined) delete process.env[VENUE_BASE_PORT_ENV]
        else process.env[VENUE_BASE_PORT_ENV] = saved
    })

    // A venue's whole port footprint: the children's planned ports plus the mirror
    // proxies, i.e. the same one-probe-sliced-twice pool start() takes.
    async function footprint (venue) {
        const planned = portCount(venue.hubCount, venue.indexerCount)
        const pool = await pickFreePorts(planned + venue.indexerCount, venue.basePort)
        const plan = planPorts(pool.slice(0, planned), venue.hubCount, venue.indexerCount)
        return [].concat(plan.hubApi, plan.p2p, plan.p2pProxy, plan.indexerApi, pool.slice(planned))
    }

    function venueAt (base, label) {
        if (base === null) delete process.env[VENUE_BASE_PORT_ENV]
        else process.env[VENUE_BASE_PORT_ENV] = String(base)
        return new AttestMirrorVenue({ label: label })
    }

    it('hands two venues with no slot base the SAME ports, which is the collision itself', async () => {
        // The defect, reproduced without a rail: a probe reports what is free, it binds
        // nothing, so a second venue probing the same base is told the same ports are
        // free and both plan onto them. Concurrently, whichever child listens second
        // dies in its `before all` hook on EADDRINUSE.
        const a = venueAt(null, 'slotless1')
        const b = venueAt(null, 'slotless2')
        assert.strictEqual(a.basePort, DEFAULT_VENUE_BASE_PORT)
        assert.strictEqual(b.basePort, DEFAULT_VENUE_BASE_PORT)
        const [pa, pb] = [await footprint(a), await footprint(b)]
        const shared = pa.filter(p => pb.includes(p))
        assert.strictEqual(pa[0], pb[0], 'two venues probing one base were handed different first ports')
        assert.strictEqual(shared.length, pa.length,
            'expected both shared-base venues to plan the same ' + pa.length + ' ports, shared ' + shared.length)
    })

    it('keeps three slot venues in three disjoint windows', async () => {
        const venues = SLOT_BASES.map((base, i) => venueAt(base, 'slot' + i))
        venues.forEach((v, i) => assert.strictEqual(v.basePort, SLOT_BASES[i]))
        const prints = []
        for (const v of venues) prints.push(await footprint(v))
        for (let i = 0; i < prints.length; i++) {
            const lo = SLOT_BASES[i]
            for (const p of prints[i])
                assert.ok(p >= lo && p < lo + SLOT_WIDTH, 'slot ' + i + ' planned ' + p + ' outside its window at ' + lo)
            for (let j = i + 1; j < prints.length; j++) {
                const shared = prints[i].filter(p => prints[j].includes(p))
                assert.deepStrictEqual(shared, [], 'slots ' + i + ' and ' + j + ' share ports: ' + shared.join(','))
            }
        }
    })

    it('reads the slot base for a venue that names none, which is every leg that builds one directly', () => {
        assert.strictEqual(resolveVenueBasePort(undefined, {}), DEFAULT_VENUE_BASE_PORT)
        assert.strictEqual(resolveVenueBasePort(undefined, { [VENUE_BASE_PORT_ENV]: '63500' }), 63500)
        assert.strictEqual(resolveVenueBasePort(undefined, { [VENUE_BASE_PORT_ENV]: '' }), DEFAULT_VENUE_BASE_PORT)
        assert.strictEqual(resolveVenueBasePort(undefined, undefined), DEFAULT_VENUE_BASE_PORT)
    })

    it('lets a caller that places its own venues keep its base', () => {
        // The bridge rail hands its two venues bases 200 apart on purpose; the slot
        // base must not move them, or the pair would land on top of each other.
        assert.strictEqual(resolveVenueBasePort(43000, { [VENUE_BASE_PORT_ENV]: '63400' }), 43000)
        process.env[VENUE_BASE_PORT_ENV] = '63400'
        assert.strictEqual(new AttestMirrorVenue({ label: 'explicit', basePort: 43200 }).basePort, 43200)
    })

    it('refuses a slot base it cannot use rather than falling back into the shared window', () => {
        for (const bad of ['sixty-three thousand', '0', '80', '65001', '63400.5'])
            assert.throws(() => resolveVenueBasePort(undefined, { [VENUE_BASE_PORT_ENV]: bad }),
                /is not a usable probe base/, 'accepted ' + bad)
    })

    // A leg under the runner is owed a window of its own, and the slot is the evidence
    // that it was owed one. Without this the export going missing would not fail: every
    // slot would quietly share 41000 and the run would come back as flaky barrier legs.
    it('refuses to default the base for a leg the runner gave a slot', () => {
        for (const slot of ['0', '1', '2'])
            assert.throws(() => resolveVenueBasePort(undefined, { [RUNNER_SLOT_ENV]: slot }),
                /names a concurrency slot but AB_VENUE_BASE_PORT is unset/, 'defaulted slot ' + slot)
        // Slot 0 is a real slot and the first one allocated. Asserted on its own because a
        // presence check written as a truthiness check waves through exactly this case.
        assert.throws(() => resolveVenueBasePort(undefined, { [RUNNER_SLOT_ENV]: '0' }),
            /names a concurrency slot/)
        // An empty or absent slot is NOT the runner, so the standalone default stands.
        for (const empty of ['', '   ', undefined, null])
            assert.strictEqual(resolveVenueBasePort(undefined, { [RUNNER_SLOT_ENV]: empty }),
                DEFAULT_VENUE_BASE_PORT, 'threw for slot ' + JSON.stringify(empty))
    })

    it('resolves normally when the runner supplies both the slot and the base', () => {
        for (const [slot, base] of [['0', '63400'], ['1', '63500'], ['2', '63600']])
            assert.strictEqual(
                resolveVenueBasePort(undefined, { [RUNNER_SLOT_ENV]: slot, [VENUE_BASE_PORT_ENV]: base }),
                Number(base))
        // An explicit base still wins over both, so the bridge rail's hand-placed pair
        // is not touched by a slot it happens to inherit.
        assert.strictEqual(
            resolveVenueBasePort(43000, { [RUNNER_SLOT_ENV]: '1', [VENUE_BASE_PORT_ENV]: '63500' }), 43000)
    })
})

describe('attestMirrorVenue: hub environment', function () {

    it('points every peer at the DELAY PROXY, not at the hub\'s own P2P port', () => {
        // The proxy is what makes a gossip delay injectable without touching the
        // hub's HTTP surface. A hub advertising its real P2P port would be dialled
        // directly and the delay lever would be attached to nothing.
        const env = buildHubEnv(hubSpec())
        assert.strictEqual(env.P2P_VALIDATOR_ADDR, '127.0.0.1:41010')
        assert.strictEqual(env.P2P_PORT, '41005')
        assert.notStrictEqual(env.P2P_VALIDATOR_ADDR, '127.0.0.1:' + env.P2P_PORT)
    })

    it('supplies the signing key under the redaction-safe name only', () => {
        // Both names resolve, but setting both to different values is a hard error
        // in the hub, and the _SECRET spelling is the one an operator's redaction
        // filter catches.
        const env = buildHubEnv(hubSpec())
        assert.strictEqual(env.SIGNING_PRIVKEY_SECRET, 'ab'.repeat(32))
        assert.strictEqual(env.SIGNING_PRIVKEY_HEX, undefined)
        assert.strictEqual(env.HUB_DB_SECRET, DB.pass)
        assert.strictEqual(env.HUB_DB_PASS, undefined)
    })

    it('leaves the hub keyless and DECLARES it, which is what lets it boot', () => {
        // Validator mode with no write key refuses to boot unless the posture is
        // declared, and the venue's registervalidator calls carry no key.
        const env = buildHubEnv(hubSpec())
        assert.strictEqual(env.HUB_API_KEY, undefined)
        assert.strictEqual(env.HUB_ALLOW_UNAUTHENTICATED, 'true')
    })

    it('carries the venue feed key, so peers can catch up from its P2P port', () => {
        // Without a feed key the P2P port stays gossip-only, every peer's catch-up
        // walk answers 404, and the hub holds its admission heights at an empty
        // floor forever.
        assert.strictEqual(buildHubEnv(hubSpec({ feedApiKey: 'f'.repeat(48) })).HUB_FEED_API_KEY, 'f'.repeat(48))
        assert.strictEqual(buildHubEnv(hubSpec()).HUB_FEED_API_KEY, undefined)
    })

    it('gives the hub a 300 s DB_QUERY_TIMEOUT, and extraEnv can still override it', () => {
        assert.strictEqual(buildHubEnv(hubSpec()).DB_QUERY_TIMEOUT, '300000')
        assert.strictEqual(buildHubEnv(hubSpec({ extraEnv: { DB_QUERY_TIMEOUT: '1000' } })).DB_QUERY_TIMEOUT, '1000')
    })

    it('carries the regtest-only timing seams as plain integer spellings', () => {
        // The hub THROWS on regtest for anything that is not a non-negative
        // integer spelling, so a number formatted as '5e0' or '05' fails at boot.
        const env = buildHubEnv(hubSpec({ forwardS: 5, batchWindowS: 30 }))
        assert.strictEqual(env.ATTEST_RESPONSE_FORWARD_S_OVERRIDE, '5')
        assert.strictEqual(env.ATTEST_BATCH_WINDOW_S_OVERRIDE, '30')
        assert.ok(/^\d+$/.test(env.ATTEST_RESPONSE_FORWARD_S_OVERRIDE))
        assert.ok(/^\d+$/.test(env.ATTEST_BATCH_WINDOW_S_OVERRIDE))
    })

    it('names the network on both gates that read it', () => {
        const env = buildHubEnv(hubSpec())
        assert.strictEqual(env.HUB_NETWORK, 'regtest')
        assert.strictEqual(env.ORACLE_EPOCH_START, '1700000000000')
    })

    it('raises the per-IP connection cap above the mesh size', () => {
        // Every validator here shares 127.0.0.1; at the production default of 3 an
        // N>4 mesh starves and the symptom is one signature and no quorum, never a
        // connection error.
        const env = buildHubEnv(hubSpec({ hubCount: 5 }))
        assert.ok(parseInt(env.P2P_MAX_CONNECTIONS_PER_IP, 10) >= 5 * 4)
    })

    it('joins the seed list the way the hub parses it', () => {
        const env = buildHubEnv(hubSpec())
        assert.deepStrictEqual(env.SEED_NODES.split(',').filter(Boolean),
            ['127.0.0.1:41011', '127.0.0.1:41012'])
    })

    it('serialises an empty seed list to an empty string, not "undefined"', () => {
        // The inbound-only hub, whose delay is total precisely because it dials
        // nobody. 'undefined' here would become one bogus seed address.
        const env = buildHubEnv(hubSpec({ seedNodes: [] }))
        assert.strictEqual(env.SEED_NODES, '')
    })

    it('refuses to build an env that is missing a load-bearing field', () => {
        for (const key of ['dbName', 'apiPort', 'p2pPort', 'proxyPort', 'privkeyHex', 'network', 'db']) {
            const spec = hubSpec()
            delete spec[key]
            assert.throws(() => buildHubEnv(spec), new RegExp('missing required field ' + key),
                'buildHubEnv accepted a spec with no ' + key)
        }
    })
})

describe('attestMirrorVenue: indexer environment', function () {

    it('keeps the three databases distinct, which is the whole mirror topology', () => {
        // HUB_DB_* is this node's local MIRROR, not the hub's authoritative
        // database: hub_db_sync owns it and re-pages it, so pointing it upstream
        // puts the hub's own rows under a replication client that deletes them.
        const env = buildIndexerEnv(indexerSpec())
        assert.strictEqual(env.INDEXER_DB_NAME, 'XChain_AM_t_Ixr0')
        assert.strictEqual(env.HUB_DB_NAME,     'XChain_AM_t_Mirror0')
        assert.strictEqual(env.DECODER_DB_NAME, 'XChain_BTC_Regtest_Decoder')
        assert.strictEqual(new Set([env.INDEXER_DB_NAME, env.HUB_DB_NAME, env.DECODER_DB_NAME]).size, 3)
    })

    it('turns the mirror on and names the hub this indexer follows', () => {
        const env = buildIndexerEnv(indexerSpec({ hubApiUrl: 'http://127.0.0.1:41004' }))
        assert.strictEqual(env.HUB_DB_SYNC_ENABLED, 'true')
        assert.strictEqual(env.HUB_API_URL, 'http://127.0.0.1:41004')
    })

    it('carries the followed hub\'s feed key, which its snapshot route demands', () => {
        assert.strictEqual(buildIndexerEnv(indexerSpec({ hubFeedApiKey: 'f'.repeat(48) })).HUB_FEED_API_KEY, 'f'.repeat(48))
        assert.strictEqual(buildIndexerEnv(indexerSpec()).HUB_FEED_API_KEY, undefined)
    })

    it('gives two indexers two DIFFERENT hubs and two different mirrors', () => {
        // Same-hub or same-mirror indexers make every dissemination assertion
        // vacuous while still passing.
        const a = buildIndexerEnv(indexerSpec())
        const b = buildIndexerEnv(indexerSpec({
            apiPort: 41021, indexerDbName: 'XChain_AM_t_Ixr1', mirrorDbName: 'XChain_AM_t_Mirror1',
            hubApiUrl: 'http://127.0.0.1:41004'
        }))
        assert.notStrictEqual(a.HUB_API_URL,  b.HUB_API_URL)
        assert.notStrictEqual(a.HUB_DB_NAME,  b.HUB_DB_NAME)
        assert.notStrictEqual(a.INDEXER_DB_NAME, b.INDEXER_DB_NAME)
        assert.notStrictEqual(a.INDEXER_API_PORT, b.INDEXER_API_PORT)
    })

    it('sets all three mirror graces, defaulting each to zero', () => {
        const env = buildIndexerEnv(indexerSpec({ graces: undefined }))
        assert.strictEqual(env.HUB_SYNC_ATTEST_RESPONSE_GRACE_S, String(DEFAULT_GRACE_S))
        assert.strictEqual(env.HUB_SYNC_PRICE_GRACE_S,           String(DEFAULT_GRACE_S))
        assert.strictEqual(env.HUB_SYNC_ORACLE_GRACE_S,          String(DEFAULT_GRACE_S))
    })

    it('spells an explicit zero as "0" rather than dropping it', () => {
        // resolveWatermarkGrace treats an empty value as unset and falls back to
        // the frozen 120, so a grace that stringified to '' would silently restore
        // the two-minute wait this venue exists to remove.
        const env = buildIndexerEnv(indexerSpec({ graces: { attestResponse: 0, price: 0, oracle: 0 } }))
        for (const key of ['HUB_SYNC_ATTEST_RESPONSE_GRACE_S', 'HUB_SYNC_PRICE_GRACE_S', 'HUB_SYNC_ORACLE_GRACE_S']) {
            assert.strictEqual(env[key], '0')
            assert.ok(/^\d+$/.test(env[key]), key + ' must be a plain integer spelling, got ' + JSON.stringify(env[key]))
        }
    })

    it('honours a non-zero grace when a drill wants one', () => {
        const env = buildIndexerEnv(indexerSpec({ graces: { attestResponse: 7, price: 0, oracle: 0 } }))
        assert.strictEqual(env.HUB_SYNC_ATTEST_RESPONSE_GRACE_S, '7')
    })

    it('refuses to build an env that is missing a load-bearing field', () => {
        for (const key of ['coin', 'network', 'apiPort', 'indexerDbName', 'mirrorDbName', 'hubApiUrl', 'db', 'decoder']) {
            const spec = indexerSpec()
            delete spec[key]
            assert.throws(() => buildIndexerEnv(spec), new RegExp('missing required field ' + key),
                'buildIndexerEnv accepted a spec with no ' + key)
        }
    })
})

describe('attestMirrorVenue: the indexer extraEnv overlays', function () {

    it('keeps the venue-wide overlay when no per-index overlay is given', () => {
        // A bridge drive's DOGE indexer gets its origin-chain endpoint through the
        // venue-wide overlay and nothing else; losing it defers every in leg forever.
        const env = mergeIndexerExtraEnv({ BTC_INDEXER_URL: 'http://127.0.0.1:41001' }, null)
        assert.deepStrictEqual(env, { BTC_INDEXER_URL: 'http://127.0.0.1:41001' })
    })

    it('layers the per-index overlay OVER the venue-wide one', () => {
        const env = mergeIndexerExtraEnv(
            { BTC_INDEXER_URL: 'http://127.0.0.1:41001', BRIDGE_PROOF_TIMEOUT_MS: 5000 },
            { BRIDGE_PROOF_TIMEOUT_MS: '9000', X_ONLY_HERE: 1 })
        assert.deepStrictEqual(env, {
            BTC_INDEXER_URL: 'http://127.0.0.1:41001', BRIDGE_PROOF_TIMEOUT_MS: '9000', X_ONLY_HERE: '1'
        })
    })

    it('stays null when neither side contributes, so an unset venue builds the env it always did', () => {
        assert.strictEqual(mergeIndexerExtraEnv(null, null), null)
        assert.strictEqual(mergeIndexerExtraEnv(undefined, undefined), null)
        assert.strictEqual(mergeIndexerExtraEnv({}, {}), null)
    })

    it('stringifies every value, since a number in a spawn env throws from child_process', () => {
        const env = mergeIndexerExtraEnv({ A: 0 }, { B: false })
        assert.deepStrictEqual(env, { A: '0', B: 'false' })
    })
})

describe('attestMirrorVenue: the ATTEST chain-response height every child gets', function () {
    const {
        AttestMirrorVenue, withChainResponseEnv, resolveChainResponseActivation,
        CHAIN_RESPONSE_ENV, MIRROR_ERA_CHAIN_RESPONSE_HEIGHT
    } = require('../../helpers/attestMirrorVenue')
    const SPAWNED = new Error('spawn captured')

    // A venue with just enough state for one spawn, whose _spawn records the env and stops.
    function capturingVenue (opts) {
        const venue = new AttestMirrorVenue(Object.assign({ label: 'chainera' }, opts || {}))
        const seen = {}
        venue.hubDb = DB
        venue.hubs = [{ index: 0, dbName: 'XChain_AM_t_Hub0', apiPort: 41000, p2pPort: 41005,
            proxyPort: 41010, p2pAddr: '127.0.0.1:41010', feedKey: 'feed-key' }]
        venue.indexers = [{ apiPort: 41020, indexerDbName: 'XChain_AM_t_Ixr0', mirrorDbName: 'XChain_AM_t_Mirror0',
            hubApiUrl: 'http://127.0.0.1:41000', followsHub: 0, chainDbPrepared: true }]
        venue['_identities'] = [{ privkeyHex: 'ab'.repeat(32) }]
        venue['_capabilityConfigPath'] = '/tmp/x/capabilities.json'
        venue.oracleEpochStart = 1700000000000
        venue['_live'] = {
            btcOracle: { url: 'http://127.0.0.1:3024', apiKey: null },
            decoder: { host: '127.0.0.1', port: 13306, name: 'XChain_BTC_Regtest_Decoder', user: 'dec', pass: 'not-a-real-password' },
            node: {}, tracker: {}, feeDestination: null
        }
        venue['_conn'] = { query: async () => [] }
        venue['_provisionMirrorSchema'] = async () => {}
        venue['_spawn'] = (name, entry, args, env) => { seen[name] = env; throw SPAWNED }
        return { venue, seen }
    }

    async function spawnBoth (venue) {
        for (const step of [() => venue['_spawnHub'](0), () => venue['_spawnIndexer'](0)]) {
            try { await step() } catch (e) { if (e !== SPAWNED) throw e }
        }
    }

    it('defaults to a height no regtest chain reaches, and refuses a spelling that would leave 0', () => {
        assert.strictEqual(resolveChainResponseActivation(undefined), MIRROR_ERA_CHAIN_RESPONSE_HEIGHT)
        assert.strictEqual(resolveChainResponseActivation(null), null)
        assert.strictEqual(resolveChainResponseActivation(500), '500')
        for (const bad of ['off', 'armed', '', '-1', '1e9']) {
            assert.throws(() => resolveChainResponseActivation(bad), /block height or null/, JSON.stringify(bad))
        }
    })

    it('layers the height under the child extraEnv, so a drill overlay still wins', () => {
        assert.deepStrictEqual(withChainResponseEnv('9999999999', null), { [CHAIN_RESPONSE_ENV]: '9999999999' })
        assert.deepStrictEqual(withChainResponseEnv('9999999999', { A: '1', [CHAIN_RESPONSE_ENV]: '0' }),
            { [CHAIN_RESPONSE_ENV]: '0', A: '1' })
        const extra = { A: '1' }
        assert.strictEqual(withChainResponseEnv(null, extra), extra, 'null keeps the object the venue always passed')
    })

    it('reaches the hub and the indexer spawn with one value, mirror era by default', async () => {
        const { venue, seen } = capturingVenue()
        await spawnBoth(venue)
        assert.strictEqual(seen.hub0[CHAIN_RESPONSE_ENV], MIRROR_ERA_CHAIN_RESPONSE_HEIGHT)
        assert.strictEqual(seen.indexer0[CHAIN_RESPONSE_ENV], MIRROR_ERA_CHAIN_RESPONSE_HEIGHT)
    })

    it('spawns hubs and indexers with the named regtest gates, under any overlay of their own', async () => {
        const [rowRoot, fold] = ['XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION', 'XC_ANCHOR_FOLD_REGTEST_ACTIVATION']
        const { venue, seen } = capturingVenue({
            regtestGates: { [rowRoot]: 0, [fold]: 0 }, hubExtraEnv: { [fold]: '7' }, indexerExtraEnv: { [fold]: '8' }
        })
        await spawnBoth(venue)
        assert.deepStrictEqual([seen.hub0[rowRoot], seen.hub0[fold]], ['0', '7'])
        assert.deepStrictEqual([seen.indexer0[rowRoot], seen.indexer0[fold]], ['0', '8'])
    })

    it('carries a drill height to both children and leaves both unset for null', async () => {
        const named = capturingVenue({ chainResponseActivation: 750, indexerExtraEnv: { X_ONLY_HERE: '1' } })
        await spawnBoth(named.venue)
        assert.strictEqual(named.seen.hub0[CHAIN_RESPONSE_ENV], '750')
        assert.strictEqual(named.seen.indexer0[CHAIN_RESPONSE_ENV], '750')
        assert.strictEqual(named.seen.indexer0.X_ONLY_HERE, '1', 'the venue-wide overlay survives')
        const committed = capturingVenue({ chainResponseActivation: null })
        await spawnBoth(committed.venue)
        assert.strictEqual(committed.seen.hub0[CHAIN_RESPONSE_ENV], undefined)
        assert.strictEqual(committed.seen.indexer0[CHAIN_RESPONSE_ENV], undefined)
    })
})

describe('attestMirrorVenue: the outside-the-responsible-set picker', function () {

    const indexers = [
        { index: 0, followsHub: 0, hubPubkey: 'aa'.repeat(32) },
        { index: 1, followsHub: 4, hubPubkey: 'bb'.repeat(32) }
    ]

    it('picks the indexer whose hub never ran the round', () => {
        const responsible = ['aa'.repeat(32), 'cc'.repeat(32), 'dd'.repeat(32)]
        assert.strictEqual(pickOutsideIndexer(indexers, responsible).index, 1)
    })

    it('compares pubkeys case-insensitively', () => {
        // The set arrives in three spellings across this codebase (registration,
        // the lower-cased ranking, and a mirror row's signer_pubkeys). A
        // case-sensitive compare reports EVERY indexer as outside the set, which
        // is a dissemination test that passes without testing anything.
        const responsible = ['AA'.repeat(32), 'CC'.repeat(32), 'DD'.repeat(32)]
        assert.strictEqual(pickOutsideIndexer(indexers, responsible).index, 1)
    })

    it('throws rather than returning null when every indexer is inside', () => {
        const responsible = ['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32)]
        assert.throws(() => pickOutsideIndexer(indexers, responsible),
            /every indexer follows a hub inside the responsible set/)
    })

    it('refuses an empty responsible set instead of calling everything outside it', () => {
        assert.throws(() => pickOutsideIndexer(indexers, []), /empty responsible set/)
    })
})

describe('attestMirrorVenue: timing invariants', function () {
    // The two verdicts the guard branches on, built here rather than read off whichever
    // hub checkout happens to be resolvable. The wall-clock band is the value the hub
    // carried at the revision that keyed windows that way; pinning the arithmetic to a
    // literal is what keeps these cases meaningful in a checkout whose hub has moved.
    // resolveWindowKeying's own reading of a live hub is covered further down.
    const SIGNED = { key: WINDOW_KEY_SIGNED, boundarySkewS: null }
    const WALL   = { key: WINDOW_KEY_WALL_CLOCK, boundarySkewS: 5 }

    it('accepts the venue defaults, which is the combination every drill runs', () => {
        assert.doesNotThrow(() =>
            assertTimingInvariants(DEFAULT_FORWARD_S, DEFAULT_BATCH_WINDOW_S, SIGNED))
        assert.doesNotThrow(() =>
            assertTimingInvariants(DEFAULT_FORWARD_S, DEFAULT_BATCH_WINDOW_S, WALL))
    })

    it('refuses a forward margin at or below the gossip hop, naming both values', () => {
        // At the hop exactly, not merely below it: a row arriving the instant it becomes
        // applicable is already too late for the follower to bound it.
        for (const keying of [SIGNED, WALL]) {
            assert.throws(
                () => assertTimingInvariants(GOSSIP_HOP_BUDGET_S, DEFAULT_BATCH_WINDOW_S, keying),
                (e) => /refusing to boot/.test(e.message) &&
                       /ATTEST_RESPONSE_FORWARD_S_OVERRIDE=2s/.test(e.message) &&
                       /gossip hop/.test(e.message))
        }
    })

    it('says the margin also guards the co-signer rebuild, but only under signed keying', () => {
        // Under the signed key the margin is what gives a co-signer time to hold the same
        // rows the leader does when a window closes. The wall-clock hub has the band for
        // that, so its refusal must NOT claim the second reason.
        assert.throws(
            () => assertTimingInvariants(GOSSIP_HOP_BUDGET_S, DEFAULT_BATCH_WINDOW_S, SIGNED),
            /co-signer can rebuild a closing window/)
        assert.throws(
            () => assertTimingInvariants(GOSSIP_HOP_BUDGET_S, DEFAULT_BATCH_WINDOW_S, WALL),
            (e) => /refusing to boot/.test(e.message) && !/co-signer/.test(e.message))
    })

    it('refuses a window whose quarter-clamped completeness band falls under the hop', () => {
        // 4s window: the band clamps to floor(4/4) = 1s, under the 2s hop, so two hubs
        // straddling a boundary intermittently cost the window its quorum. This is the
        // exact shape that reads as a flaky AT5 rather than as a bad knob.
        assert.throws(
            () => assertTimingInvariants(DEFAULT_FORWARD_S, 4, WALL),
            (e) => /refusing to boot/.test(e.message) &&
                   /completeness band is min\(BOUNDARY_SKEW_S 5, floor\(4\/4\) = 1\) = 1s/.test(e.message) &&
                   /batchWindowS >= 8s/.test(e.message))
    })

    it('holds the band at the boundary window size rather than one either side of it', () => {
        // The rule is band >= hop, so at a 2s band (an 8s window) it passes and at 7s it
        // does not. Pinned because an off-by-one here is invisible until a drill flakes.
        assert.doesNotThrow(() => assertTimingInvariants(DEFAULT_FORWARD_S, 8, WALL))
        assert.throws(() => assertTimingInvariants(DEFAULT_FORWARD_S, 7, WALL),
            /refusing to boot/)
    })

    it('applies no band rule at all under signed keying, at any window size', () => {
        // The straddle the band forgives cannot happen when every hub reads the same signed
        // value, so a 1s window is legal there while it is refused under wall clock. This is
        // the case that would red if the band rule were left applying to both keyings, which
        // is exactly the defect that stopped the venue booting against the shipped hub.
        assert.doesNotThrow(() => assertTimingInvariants(DEFAULT_FORWARD_S, 1, SIGNED))
        assert.throws(() => assertTimingInvariants(DEFAULT_FORWARD_S, 1, WALL), /refusing to boot/)
    })

    it('refuses an absent boundary band under wall-clock keying rather than checking nothing', () => {
        // Under that keying the band is the whole of rule B, so a verdict that carries no
        // usable band must refuse rather than pass the window against nothing.
        for (const absent of [undefined, null, 0, NaN]) {
            assert.throws(
                () => assertTimingInvariants(DEFAULT_FORWARD_S, DEFAULT_BATCH_WINDOW_S,
                    { key: WINDOW_KEY_WALL_CLOCK, boundarySkewS: absent }),
                /boundarySkewS must be a positive number/)
        }
    })

    it('refuses a keying verdict it does not recognize rather than picking a rule', () => {
        // A third keying is not a missing detail: the guard would be judging a mechanism
        // the hub does not have. Includes the pre-rewrite call shape, a bare number, which
        // must not be read as a band any more.
        for (const bad of [undefined, null, 5, {}, { key: 'block_index' }, 'effective_time']) {
            assert.throws(
                () => assertTimingInvariants(DEFAULT_FORWARD_S, DEFAULT_BATCH_WINDOW_S, bad),
                /window keying must be the verdict of resolveWindowKeying/)
        }
    })

    it('refuses a non-positive or unset knob rather than treating it as zero', () => {
        for (const bad of [0, -1, undefined, null, NaN, 'soon']) {
            assert.throws(() => assertTimingInvariants(bad, DEFAULT_BATCH_WINDOW_S, SIGNED),
                /must be a positive number/)
            assert.throws(() => assertTimingInvariants(DEFAULT_FORWARD_S, bad, SIGNED),
                /must be a positive number/)
        }
    })
})

describe('attestMirrorVenue: reading the hub\'s window keying', function () {
    // The venue resolves ONE hub checkout, so the keyings it does not currently have are
    // reached by driving the resolver's decision against stand-in publisher shapes. The
    // real hub is then read for real in the last case, which is what ties the decision to
    // the code being driven rather than to these stand-ins.
    //
    // The clause has to be BAKED INTO the stand-in's source, not closed over: the resolver
    // reads the function's own text, and a closed-over variable leaves that text saying
    // `whereClause` and every stand-in looking identical.
    const publisherWith = (whereClause, extra) => Object.assign(
        function AttestationBatchPublisher() {}, extra || {},
        { prototype: { selectWindowRows: new Function('a', 'b',
            'return this.q(' + JSON.stringify(whereClause) + ', [a, b])') } })

    it('reads the shipped hub and calls its window signed, with no band', () => {
        // The real module, not a stand-in: this is the case that failed before the rewrite,
        // when the resolver demanded a constant the hub had correctly deleted.
        const verdict = resolveWindowKeying()
        assert.strictEqual(verdict.key, WINDOW_KEY_SIGNED)
        assert.strictEqual(verdict.boundarySkewS, null)
    })

    it('refuses a publisher whose window read matches neither column', () => {
        assert.throws(() => resolveWindowKeyingFrom(publisherWith('WHERE network = ? AND id >= ?')),
            (e) => /refusing to boot/.test(e.message) && /matches neither/.test(e.message))
    })

    it('refuses a publisher whose window read matches both columns', () => {
        assert.throws(() => resolveWindowKeyingFrom(publisherWith(
            'WHERE finalized_at >= ? AND effective_time >= ?')),
            /matches both/)
    })

    it('reads the band only once the window read says wall clock', () => {
        const withBand = publisherWith('WHERE network = ? AND finalized_at >= ? AND finalized_at < ?',
            { BOUNDARY_SKEW_S: 5 })
        assert.deepStrictEqual(resolveWindowKeyingFrom(withBand),
            { key: WINDOW_KEY_WALL_CLOCK, boundarySkewS: 5 })

        // A signed-keying hub that still carries the constant is signed, not wall clock:
        // the read decides, not the leftover export.
        const signedWithStaleBand = publisherWith(
            'WHERE network = ? AND effective_time >= ? AND effective_time < ?', { BOUNDARY_SKEW_S: 5 })
        assert.strictEqual(resolveWindowKeyingFrom(signedWithStaleBand).key, WINDOW_KEY_SIGNED)
    })

    it('refuses a wall-clock publisher that exports no usable band', () => {
        assert.throws(() => resolveWindowKeyingFrom(publisherWith(
            'WHERE network = ? AND finalized_at >= ? AND finalized_at < ?')),
            (e) => /refusing to boot/.test(e.message) &&
                   /keys its batch window on finalized_at but exports no positive BOUNDARY_SKEW_S/.test(e.message))
    })
})

describe('attestMirrorVenue: the decoder credential', function () {
    // Saved and restored around each case: these are process-wide and a leak here would
    // silently change what a later case resolves.
    let savedUser, savedPass
    beforeEach(() => {
        savedUser = process.env.DECODER_DB_USER
        savedPass = process.env.DECODER_DB_PASS
        delete process.env.DECODER_DB_USER
        delete process.env.DECODER_DB_PASS
    })
    afterEach(() => {
        if (savedUser === undefined) delete process.env.DECODER_DB_USER
        else process.env.DECODER_DB_USER = savedUser
        if (savedPass === undefined) delete process.env.DECODER_DB_PASS
        else process.env.DECODER_DB_PASS = savedPass
    })

    // A coin/network pair with no sidecar on disk, so these cases exercise the oracle and
    // environment branches without depending on the checkout's own config files.
    const NO_SIDECAR = ['nosuchcoin', 'nosuchnet']

    it('refuses the hub oracle redaction sentinel instead of trying to authenticate with it', () => {
        // The failure this run actually hit. Passing '[redacted]' to MariaDB yields
        // ER_ACCESS_DENIED_ERROR, which reads as a rotated password and sends the reader
        // looking for a credential rotation that never happened.
        const out = resolveDecoderCredential(
            { user: 'xchain_decoder_x', pass: HUB_CONFIG_REDACTION }, ...NO_SIDECAR)
        assert.ok(out.problem, 'expected a refusal, got a credential from the sentinel')
        assert.match(out.problem, /redacts every password/)
        assert.match(out.problem, /DECODER_DB_PASS/)
        assert.strictEqual(out.pass, undefined, 'the sentinel must never be handed back as a password')
    })

    it('refuses an absent password the same way, rather than handing back undefined', () => {
        const out = resolveDecoderCredential({ user: 'xchain_decoder_x' }, ...NO_SIDECAR)
        assert.ok(out.problem)
        assert.strictEqual(out.pass, undefined)
    })

    it('prefers an explicit environment credential and says where it came from', () => {
        process.env.DECODER_DB_PASS = 'from-the-environment'
        const out = resolveDecoderCredential(
            { user: 'xchain_decoder_x', pass: HUB_CONFIG_REDACTION }, ...NO_SIDECAR)
        assert.strictEqual(out.pass, 'from-the-environment')
        assert.strictEqual(out.user, 'xchain_decoder_x')
        assert.match(out.source, /environment/)
    })

    it('lets the environment override the user as well as the password', () => {
        process.env.DECODER_DB_PASS = 'from-the-environment'
        process.env.DECODER_DB_USER = 'someone_else'
        const out = resolveDecoderCredential({ user: 'xchain_decoder_x' }, ...NO_SIDECAR)
        assert.strictEqual(out.user, 'someone_else')
    })

    it('ignores the environment credential entirely when it is not this coin\'s', () => {
        // A venue for a coin the harness .env does not describe (AT5's DOGE reader):
        // taking Bitcoin's decoder user there authenticates and then fails
        // ER_TABLEACCESS_DENIED on the other coin's database, which reads as a venue
        // that cannot start rather than as the wrong credential.
        process.env.DECODER_DB_PASS = 'from-the-environment'
        process.env.DECODER_DB_USER = 'someone_else'
        const out = resolveDecoderCredential(
            { user: 'xchain_decoder_x', pass: 'a-real-password' }, ...NO_SIDECAR, false)
        assert.strictEqual(out.user, 'xchain_decoder_x')
        assert.strictEqual(out.pass, 'a-real-password')
        assert.match(out.source, /config oracle/)
    })

    it('uses an unredacted oracle password when one is genuinely served', () => {
        // Not dead code: a hub configured without redaction, or a future one that serves
        // credentials to authenticated callers, must still work.
        const out = resolveDecoderCredential(
            { user: 'xchain_decoder_x', pass: 'a-real-password' }, ...NO_SIDECAR)
        assert.strictEqual(out.pass, 'a-real-password')
        assert.match(out.source, /config oracle/)
    })

    it('names the missing sidecar in the refusal so the reader knows which store to fix', () => {
        const out = resolveDecoderCredential(
            { user: 'xchain_decoder_x', pass: HUB_CONFIG_REDACTION }, ...NO_SIDECAR)
        assert.match(out.problem, /no nosuchcoin-nosuchnet\.local config sidecar was found/)
    })
})

describe('attestMirrorVenue: the llm precondition', function () {
    // The three things live in different places and a box can have any subset, which is
    // why the refusal has to say WHICH. Every probe is injected so these cases describe
    // boxes this run is not on.
    const OK = {
        dirExists: () => true,
        isExecutable: (p) => p === '/opt/venue-fixture/bin/claude',
        resolveCredential: () => ({ ok: true, source: 'hub_token' })
    }
    const HUB_ENV = { HUB_CLAUDE_CONFIG_DIR: '/opt/venue-fixture/creds', HUB_CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' }
    const SPEC = { claudeConfigDir: '/opt/venue-fixture/creds', pathEnv: '/usr/bin:/opt/venue-fixture/bin', hubEnv: HUB_ENV }

    it('passes when all three are present', () => {
        assert.doesNotThrow(() => assertLlmAvailable(SPEC, OK))
    })

    it('names the DIRECTORY when only the directory is missing', () => {
        const probes = Object.assign({}, OK, { dirExists: () => false })
        assert.throws(() => assertLlmAvailable(SPEC, probes), (e) => {
            assert.match(e.message, /1 of the 3 things/)
            assert.match(e.message, /credential directory \/opt\/venue-fixture\/creds does not exist/)
            assert.ok(!/claude` binary is not executable/.test(e.message),
                'it blamed the PATH as well, which sends the reader in the wrong direction')
            return true
        })
    })

    it('names the PATH when only the binary is missing, and shows the PATH searched', () => {
        const probes = Object.assign({}, OK, { isExecutable: () => false })
        assert.throws(() => assertLlmAvailable(SPEC, probes), (e) => {
            assert.match(e.message, /1 of the 3 things/)
            assert.match(e.message, /binary is not executable on the PATH THE HUBS WILL RECEIVE/)
            assert.match(e.message, /usr\/bin:\/opt\/venue-fixture\/bin/)
            assert.ok(!/does not exist ON THIS BOX/.test(e.message),
                'it blamed the credentials as well, which is the exact confusion this avoids')
            return true
        })
    })

    // A directory that exists is not a credential (a stub or a logged-out husk is a
    // directory too), and only the hub's own resolver knows what counts as one.
    it('names the CREDENTIAL when the directory exists but the hub resolver finds nothing in it', () => {
        const probes = Object.assign({}, OK, {
            resolveCredential: () => ({ ok: false, reason: 'no_credential_configured' })
        })
        assert.throws(() => assertLlmAvailable(SPEC, probes), (e) => {
            assert.match(e.message, /1 of the 3 things/)
            assert.match(e.message, /no credential the hub can resolve/)
            assert.match(e.message, /source the hub token env file/)
            assert.ok(!/does not exist ON THIS BOX/.test(e.message),
                'it blamed the directory, which exists; the reader would go looking for a path')
            assert.ok(!/binary is not executable/.test(e.message),
                'it blamed the PATH as well, which sends the reader in the wrong direction')
            return true
        })
    })

    it('hands the resolver the env the HUB CHILDREN receive, never the harness environment', () => {
        // The harness may be logged into an interactive CLAUDE_CONFIG_DIR or carry an
        // ambient ANTHROPIC_API_KEY; the children get neither, so a probe that consulted
        // process.env would pass here and fail in every hub.
        let seen = null
        const probes = Object.assign({}, OK, {
            resolveCredential: (env) => { seen = env; return { ok: true, source: 'hub_token' } }
        })
        assertLlmAvailable(SPEC, probes)
        assert.deepStrictEqual(seen, HUB_ENV)
    })

    it('treats a resolver that throws as no credential rather than as a pass', () => {
        const probes = Object.assign({}, OK, { resolveCredential: () => { throw new Error('boom') } })
        assert.throws(() => assertLlmAvailable(SPEC, probes), /no credential the hub can resolve/)
    })

    it('names ALL THREE when nothing is present', () => {
        assert.throws(
            () => assertLlmAvailable(SPEC, {
                dirExists: () => false, isExecutable: () => false, resolveCredential: () => ({ ok: false })
            }),
            /3 of the 3 things/)
    })

    it('refuses an unconfigured credential directory rather than falling back to an interactive one', () => {
        // The venue must never inherit whichever store the operator happens to be logged
        // into, so an absent config is its own named failure and not a default.
        assert.throws(
            () => assertLlmAvailable({ claudeConfigDir: null, pathEnv: SPEC.pathEnv, hubEnv: {} }, OK),
            /no credential directory is configured/)
    })

    it('searches PATH entries in order and tolerates a trailing slash', () => {
        const probes = Object.assign({}, OK, { isExecutable: (p) => p === '/opt/bin/claude' })
        assert.doesNotThrow(() =>
            assertLlmAvailable({ claudeConfigDir: '/d', pathEnv: '/usr/bin:/opt/bin/', hubEnv: HUB_ENV }, probes))
    })

    it('reports an empty PATH as empty rather than as a mysterious absence', () => {
        assert.throws(
            () => assertLlmAvailable({ claudeConfigDir: '/d', pathEnv: '', hubEnv: HUB_ENV }, OK),
            /<empty>/)
    })

    it('builds the hub credential env from the policy directory plus ONLY the credential keys of the extra env', () => {
        // A signer WIF rides in the same hubExtraEnv as the token; it is needed by the
        // children but is no business of the credential probe.
        const env = hubCredentialEnv('/opt/venue-fixture/creds', {
            HUB_CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token', ORACLE_SIGNER_WIF: 'not-for-the-probe', ANTHROPIC_API_KEY: '  '
        })
        assert.deepStrictEqual(env, { HUB_CLAUDE_CONFIG_DIR: '/opt/venue-fixture/creds', HUB_CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' })
        assert.deepStrictEqual(hubCredentialEnv(null, null), {})
    })

    it('exports real probes whose credential half IS the hub resolver, so the venue cannot disagree with its hubs', () => {
        // The hub's resolver, given the env a hub child will receive, must agree with the
        // probe on the same env: same module, same answer. A token-only env resolves; an
        // env with a directory that has no credentials file and no token does not.
        const { resolveHubLlmAuth } = require('../../../../xchain-hub/src/lib/hub_credentials.js')
        const probes = llmProbes()
        const tokenEnv = { HUB_CLAUDE_CONFIG_DIR: '/nonexistent/venue-fixture', HUB_CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' }
        const bareEnv  = { HUB_CLAUDE_CONFIG_DIR: '/nonexistent/venue-fixture' }
        assert.strictEqual(probes.resolveCredential(tokenEnv).ok, true)
        assert.strictEqual(probes.resolveCredential(tokenEnv).ok, resolveHubLlmAuth({ env: tokenEnv }).ok)
        // Whatever this box holds in the hub's default directory, the probe and the hub
        // must read it the same way; the value is the box's, the agreement is the claim.
        assert.strictEqual(probes.resolveCredential(bareEnv).ok, resolveHubLlmAuth({ env: bareEnv }).ok)
        assert.strictEqual(typeof probes.dirExists, 'function')
        assert.strictEqual(typeof probes.isExecutable, 'function')
    })
})

describe('attestMirrorVenue: mirror barrier graces', function () {
    // The barriers sit in sequence in ONE block loop, so the first one whose grace is
    // not turned down parks the block and every barrier after it is never reached.
    // Turning down a subset is therefore not a partial win, it is a wedge, and it made
    // the attest-response barrier unobservable behind anchor_attest_barrier.
    const { HUB_SYNC_WATERMARK_GRACE_S } =
        require('../../../../xchain-indexer/src/hub/hub_db_sync.js')

    function indexerEnv(graces) {
        return buildIndexerEnv({
            coin: 'bitcoin', network: 'regtest', apiPort: 61015,
            indexerDbName: 'XChain_AM_MVH_x_Ixr0', mirrorDbName: 'XChain_AM_MVH_x_Mirror0',
            hubApiUrl: 'http://127.0.0.1:61000',
            db: { host: '127.0.0.1', port: 13306, user: 'u', pass: 'p' },
            decoder: { host: '127.0.0.1', port: 13306, name: 'D', user: 'du', pass: 'dp' },
            graces: graces
        })
    }

    it('zeroes EVERY barrier the indexer has a grace for, not a hand-listed subset', () => {
        const env = indexerEnv(undefined)
        const missing = []
        for (const barrier of Object.keys(HUB_SYNC_WATERMARK_GRACE_S)) {
            const key = 'HUB_SYNC_' + barrier.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase() + '_GRACE_S'
            if (env[key] === undefined) missing.push(barrier + ' (' + key + ')')
            else assert.strictEqual(env[key], '0', key + ' is ' + env[key] + ' rather than 0')
        }
        assert.deepStrictEqual(missing, [],
            'these barriers get no grace override, so the first of them parks every block ' +
            'and the barriers after it are never reached: ' + missing.join(', '))
    })

    it('covers the barriers that were previously missed by name', () => {
        // Named explicitly because these three are the ones that were left frozen, and a
        // generated set that silently stopped covering them would otherwise pass.
        const env = indexerEnv(undefined)
        for (const key of ['HUB_SYNC_ANCHOR_ATTEST_GRACE_S', 'HUB_SYNC_MATCH_GRACE_S',
                           'HUB_SYNC_CALL_GRACE_S']) {
            assert.strictEqual(env[key], '0', key + ' must be turned down on the venue')
        }
    })

    it('still lets one barrier be overridden by name without disturbing the others', () => {
        const env = indexerEnv({ attestResponse: 7 })
        assert.strictEqual(env.HUB_SYNC_ATTEST_RESPONSE_GRACE_S, '7')
        assert.strictEqual(env.HUB_SYNC_ANCHOR_ATTEST_GRACE_S, '0')
    })
})

describe('attestMirrorVenue: database naming', function () {
    // The hub account's CREATE grant is `XChain\_%\_MVH\_%` and nothing else. A name
    // outside it fails at the first CREATE DATABASE on a live venue and in no pure test,
    // so the pattern is asserted here in the same shape MariaDB matches it.
    it('produces names the pattern-restricted CREATE grant actually admits', () => {
        const grant = /^XChain_.*_MVH_.*$/
        for (const suffix of ['Hub0', 'Ixr1', 'Mirror1']) {
            const name = DB_PREFIX + 'smoke_12345_abc_' + suffix
            assert.ok(grant.test(name), name + ' is outside the granted pattern')
            assert.ok(/^[A-Za-z0-9_]+$/.test(name), name + ' is not a plain identifier')
        }
    })
})

describe('attestMirrorVenue: reusable chain databases', function () {
    const { AttestMirrorVenue } = require('../../helpers/attestMirrorVenue')
    const envKeys = ['INDEXER_DB_NAME', 'INDEXER_DB_USER', 'INDEXER_DB_PASS']
    const originalLog = console.log
    let savedEnv

    beforeEach(() => {
        savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
        process.env.INDEXER_DB_NAME = 'Standing_Chain'
        process.env.INDEXER_DB_USER = 'reader'
        process.env.INDEXER_DB_PASS = 'not-a-real-password'
    })

    afterEach(() => {
        console.log = originalLog
        for (const key of envKeys) {
            if (savedEnv[key] === undefined) delete process.env[key]
            else process.env[key] = savedEnv[key]
        }
    })

    function reuseFixture(standingLedger) {
        const state = { seeded: 0, logs: [], sourceEnded: false }
        const venue = new AttestMirrorVenue({ label: 'reuse', hubDb: DB })
        venue['_conn'] = {
            query: async (sql) => {
                if (sql.startsWith('CREATE DATABASE')) return []
                if (sql.includes('.events WHERE code IN')) return []
                if (sql.includes('information_schema.TABLES')) return [{ c: 1 }]
                if (sql.includes('MAX(block_index)')) return [{ hi: 73 }]
                if (sql.includes('COUNT(*)')) return [{ n: 19 }]
                if (sql.includes('ledger_hash')) return [{ ledger_hash: 'venue-ledger' }]
                throw new Error('unexpected venue query: ' + sql)
            }
        }
        venue['_createChainDbConnection'] = async () => ({
            query: async (sql) => {
                if (sql.includes('MAX(block_index)')) return [{ hi: 75 }]
                if (sql.includes('COUNT(*)')) return [{ n: 19 }]
                if (sql.includes('ledger_hash')) return [{ ledger_hash: standingLedger }]
                throw new Error('unexpected standing query: ' + sql)
            },
            end: async () => { state.sourceEnded = true }
        })
        venue['_seedChainDbFromStanding'] = async () => { state.seeded++ }
        console.log = (line) => state.logs.push(String(line))
        return { venue, state, ix: { index: 5, indexerDbName: 'XChain_AM_reuse_Ixr5' } }
    }

    it('re-seeds equal action counts when the ledger hash differs', async () => {
        const { venue, state, ix } = reuseFixture('standing-ledger')
        await venue['_cloneChainDbFromStanding'](ix)
        assert.strictEqual(state.seeded, 1)
        assert.strictEqual(state.sourceEnded, true)
        assert.match(state.logs.join('\n'), /indexer 5.*matching action counts.*different ledger hash.*re-seeded/i)
    })

    it('reuses equal action counts when the ledger hash matches', async () => {
        const { venue, state, ix } = reuseFixture('venue-ledger')
        await venue['_cloneChainDbFromStanding'](ix)
        assert.strictEqual(state.seeded, 0)
        assert.strictEqual(state.sourceEnded, true)
        assert.match(state.logs.join('\n'), /indexer 5.*same ledger hash.*not re-seeding/i)
    })

    it('re-seeds a database whose seed never finished, even when its ledger hash matches', async () => {
        const { venue, state, ix } = reuseFixture('venue-ledger')
        let standingOpened = false
        venue['_conn'] = {
            query: async (sql, params) => {
                if (sql.startsWith('CREATE DATABASE')) return []
                if (sql.includes('.events WHERE code IN')) return []
                if (sql.includes('information_schema.TABLES'))
                    return [{ c: params[1] === 'venue_seed_complete' ? 0 : 1 }]
                throw new Error('unexpected venue query: ' + sql)
            }
        }
        venue['_createChainDbConnection'] = async () => { standingOpened = true; throw new Error('no agreement read expected') }
        await venue['_cloneChainDbFromStanding'](ix)
        assert.strictEqual(state.seeded, 1)
        assert.strictEqual(standingOpened, false)
        assert.match(state.logs.join('\n'), /indexer 5.*no venue_seed_complete marker.*re-seeded/i)
    })

    function seedFixture(failOn) {
        const venue = new AttestMirrorVenue({ label: 'seed', hubDb: DB })
        const src = [], dst = []
        venue['_createChainDbConnection'] = async (opts) => {
            const log = opts.user === DB.user ? dst : src
            return {
                query: async (q) => {
                    log.push(q)
                    if (q === 'SHOW TABLES') return [{ t: 'blocks' }, { t: 'unstakes' }]
                    return []
                },
                end: async () => { log.push('END') },
            }
        }
        venue['_copyChainTable'] = async (s, d, t) => {
            if (t === failOn) throw new Error('copy cut off at ' + t)
            dst.push('COPY ' + t)
            return 2
        }
        return { venue, src, dst }
    }

    it('seeds from one standing snapshot and marks the database complete only after the last table', async () => {
        const { venue, src, dst } = seedFixture(null)
        const saved = console.log
        console.log = () => {}
        try { await venue['_seedChainDbFromStanding']({ index: 0, indexerDbName: 'XChain_AM_MVH_seed_Ixr0' }, 'XChain_BTC_Regtest_Indexer') }
        finally { console.log = saved }
        assert.strictEqual(dst[0], 'DROP TABLE IF EXISTS `venue_seed_complete`')
        assert.ok(src.indexOf('START TRANSACTION WITH CONSISTENT SNAPSHOT') < src.indexOf('SHOW TABLES'))
        assert.ok(src.indexOf('START TRANSACTION WITH CONSISTENT SNAPSHOT') >= 0)
        assert.ok(src.includes('COMMIT'))
        const create = dst.findIndex((q) => q.startsWith('CREATE TABLE `venue_seed_complete`'))
        assert.ok(create > dst.lastIndexOf('COPY unstakes'), 'the marker is written after the last table')
        assert.ok(dst[create + 1].startsWith('INSERT INTO `venue_seed_complete`'))
    })

    it('leaves no completion marker when the seed is cut off part way', async () => {
        const { venue, dst } = seedFixture('unstakes')
        await assert.rejects(venue['_seedChainDbFromStanding']({ index: 0, indexerDbName: 'XChain_AM_MVH_seed_Ixr0' },
            'XChain_BTC_Regtest_Indexer'), /cut off at unstakes/)
        assert.strictEqual(dst[0], 'DROP TABLE IF EXISTS `venue_seed_complete`')
        assert.ok(!dst.some((q) => q.startsWith('CREATE TABLE `venue_seed_complete`')))
    })

    function prepareFixture(agreeing) {
        const calls = []
        const venue = new AttestMirrorVenue({ label: 'prep', hubDb: DB })
        venue.indexers = [0, 1, 2].map((i) => ({ index: i, indexerDbName: 'XChain_AM_MVH_prep_Ixr' + i }))
        venue['_conn'] = { query: async () => [] }
        venue['_reuseChainDbIfMatching'] = async (ix) => agreeing.includes(ix.index)
        venue['_seedChainDbFromStanding'] = async (ix) => { calls.push('seed ' + ix.index) }
        venue['_copyChainDbWithinVenue'] = async (from, ix) => { calls.push('copy ' + from + ' -> ' + ix.index) }
        return { venue, calls }
    }

    it('seeds the first chain database once and copies it to the rest inside the venue', async () => {
        const { venue, calls } = prepareFixture([])
        await venue['_prepareChainDbs']()
        assert.deepStrictEqual(calls, [
            'seed 0',
            'copy XChain_AM_MVH_prep_Ixr0 -> 1',
            'copy XChain_AM_MVH_prep_Ixr0 -> 2',
        ])
        assert.ok(venue.indexers.every((ix) => ix.chainDbPrepared === true))
    })

    it('keeps an agreeing database and copies it to one that diverged', async () => {
        const { venue, calls } = prepareFixture([0, 2])
        await venue['_prepareChainDbs']()
        assert.deepStrictEqual(calls, ['copy XChain_AM_MVH_prep_Ixr0 -> 1'])
    })

    it('leaves a replay venue to replay each indexer itself', async () => {
        const { venue, calls } = prepareFixture([])
        venue.replayChain = true
        await venue['_prepareChainDbs']()
        assert.deepStrictEqual(calls, [])
        assert.ok(venue.indexers.every((ix) => ix.chainDbPrepared === undefined))
    })

    it('spawns a prepared indexer without seeding and seeds a respawned one again', async () => {
        const venue = new AttestMirrorVenue({ label: 'prep', hubDb: DB })
        const ix = { index: 0, indexerDbName: 'XChain_AM_MVH_prep_Ixr0', mirrorDbName: 'XChain_AM_MVH_prep_Mirror0', chainDbPrepared: true }
        venue.indexers = [ix]
        let seeded = 0
        venue['_cloneChainDbFromStanding'] = async () => { seeded++ }
        // Stop right after the chain database step; the mirror step is not under test.
        venue['_conn'] = { query: async () => { throw new Error('stop') } }
        await assert.rejects(venue['_spawnIndexer'](0), /stop/)
        assert.strictEqual(seeded, 0)
        assert.strictEqual(ix.chainDbPrepared, false)
        await assert.rejects(venue['_spawnIndexer'](0), /stop/)
        assert.strictEqual(seeded, 1)
    })

    it('copies every base table server-side except the hub-authored ones, skipping generated columns', async () => {
        const venue = new AttestMirrorVenue({ label: 'prep', hubDb: DB })
        const sql = []
        let opened = null, ended = false
        venue['_createChainDbConnection'] = async (opts) => {
            opened = opts
            return {
                query: async (q) => {
                    sql.push(q)
                    if (q.startsWith('SHOW FULL TABLES')) return [{ t: 'blocks' }, { t: 'price_snapshots' }, { t: 'venue_seed_complete' }, { t: 'actions' }]
                    if (q.startsWith('SHOW CREATE TABLE')) return [{ 'Create Table': 'CREATE TABLE `x` (id int) AUTO_INCREMENT=9' }]
                    if (q.startsWith('SHOW COLUMNS')) return [{ Field: 'id', Extra: '' }, { Field: 'g', Extra: 'VIRTUAL GENERATED' }]
                    if (q.startsWith('INSERT')) return { affectedRows: 5 }
                    return []
                },
                end: async () => { ended = true },
            }
        }
        const logs = []
        const saved = console.log
        console.log = (line) => logs.push(String(line))
        try {
            await venue['_copyChainDbWithinVenue']('XChain_AM_MVH_prep_Ixr0', { index: 3, indexerDbName: 'XChain_AM_MVH_prep_Ixr3' })
        } finally { console.log = saved }
        assert.strictEqual(opened.database, 'XChain_AM_MVH_prep_Ixr3')
        assert.strictEqual(opened.user, DB.user)
        assert.ok(!sql.some((q) => q.includes('price_snapshots') && !q.startsWith('SHOW FULL')))
        const inserts = sql.filter((q) => q.startsWith('INSERT'))
        assert.deepStrictEqual(inserts, [
            'INSERT INTO `blocks` (`id`) SELECT `id` FROM `XChain_AM_MVH_prep_Ixr0`.`blocks`',
            'INSERT INTO `actions` (`id`) SELECT `id` FROM `XChain_AM_MVH_prep_Ixr0`.`actions`',
            'INSERT INTO `venue_seed_complete` (source, completed_at) VALUES (?, UTC_TIMESTAMP())',
        ])
        assert.strictEqual(sql[0], 'DROP TABLE IF EXISTS `venue_seed_complete`')
        assert.ok(sql.includes('DROP TABLE IF EXISTS `blocks`'))
        assert.strictEqual(sql[sql.length - 1], 'SET SESSION UNIQUE_CHECKS = 1')
        assert.ok(ended)
        assert.match(logs.join('\n'), /copied indexer 3.*2 table\(s\), 10 row\(s\)/)
    })

    describe('the consensus gate boot record a copied chain database inherits', function () {
        const path = require('path')
        const { CHAIN_RESPONSE_ENV } = require('../../helpers/attestMirrorVenue')
        const { planGateRowRewrite } = require('../../helpers/attest_mirror_venue/gate_boot_record')
        const LEVER_ENV = 'XC_MIRROR_ADMISSION_ACTIVATION'
        const ROW_ROOT_ENV = 'XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION'
        const FOLD_ENV = 'XC_ANCHOR_FOLD_REGTEST_ACTIVATION'
        const GATE_ENVS = [CHAIN_RESPONSE_ENV, LEVER_ENV, ROW_ROOT_ENV, FOLD_ENV]
        const KEY = 'attest_chain_response_activation.ATTEST_CHAIN_RESPONSE_ACTIVATION'
        const TIP = 243
        // The indexer tree a default venue spawns, so the guard below is the one that boots.
        const src = path.join(new AttestMirrorVenue({ label: 'gate', hubDb: DB }).repoRoot, 'xchain-indexer', 'src')
        const startup = require(path.join(src, 'db', 'database', 'startup_assertions.js'))
        const { gateHeightMap } = require(path.join(src, 'consensus', 'retroactive', 'gate_heights.js'))
        const gateRegistry = require(path.join(src, 'consensus', 'gate_registry.js'))
        const { canonical } = require(path.join(src, 'consensus_rules_digest.js'))
        let savedGateEnv

        beforeEach(() => {
            savedGateEnv = GATE_ENVS.map((k) => [k, process.env[k]])
            console.log = () => {}
        })

        afterEach(() => {
            for (const [k, v] of savedGateEnv) {
                if (v === undefined) delete process.env[k]
                else process.env[k] = v
            }
        })

        // The regtest gate map the indexer resolves under `env`, through its own registry.
        function gateMap(env) {
            for (const k of GATE_ENVS) {
                if (env[k] === undefined) delete process.env[k]
                else process.env[k] = env[k]
            }
            return gateHeightMap(gateRegistry, 'regtest', 'BTC')
        }

        // An in-memory `events` table answering the indexer's record statements and the venue's.
        function eventsTable() {
            const t = { rows: [], sql: [], nextId: 1 }
            const pick = (codes, hash) => t.rows.filter((r) => codes.includes(r.code) &&
                (hash === undefined || r.witness_hash === hash))
            t.conn = {
                release: async () => {},
                query: async (sql, p) => {
                    t.sql.push(sql)
                    if (/^(START TRANSACTION|COMMIT|ROLLBACK)$/.test(sql)) return []
                    if (sql.startsWith('SELECT code, data, witness_hash FROM')) return pick(p).map((r) => Object.assign({}, r))
                    if (sql.includes("code = 'CONSENSUS_GATE_BOOT' ORDER BY id DESC LIMIT 1"))
                        return pick(['CONSENSUS_GATE_BOOT']).slice(-1)
                    if (sql.includes("code = 'CONSENSUS_GATE_HEIGHT' AND witness_hash = ?"))
                        return pick(['CONSENSUS_GATE_HEIGHT'], p[0])
                    if (sql.startsWith('UPDATE') && sql.includes('SET data = ?')) {
                        const hit = pick([p[1]], p[2]).filter((r) => r.data === p[3])
                        for (const r of hit) r.data = p[0]
                        return { affectedRows: hit.length }
                    }
                    if (sql.startsWith('UPDATE') && sql.includes('SET witness_hash = ?')) {
                        const hit = pick([p[1], p[2]], p[3])
                        for (const r of hit) r.witness_hash = p[0]
                        return { affectedRows: hit.length }
                    }
                    if (sql.startsWith('DELETE FROM events WHERE code IN')) {
                        t.rows = t.rows.filter((r) => !/^CONSENSUS_GATE_(HEIGHT|BOOT)$/.test(r.code))
                        return { affectedRows: 0 }
                    }
                    if (sql.startsWith('INSERT INTO events')) {
                        const code = sql.includes("'CONSENSUS_GATE_BOOT'") ? 'CONSENSUS_GATE_BOOT' : 'CONSENSUS_GATE_HEIGHT'
                        t.rows.push({ id: t.nextId++, code, data: p[0], witness_hash: p[1] })
                        return { affectedRows: 1 }
                    }
                    throw new Error('unexpected events query: ' + sql)
                }
            }
            return t
        }

        // One indexer boot against `table`: the indexer's own record, witness and move guard.
        function boot(table, map) {
            return startup.recordConsensusGateBoot.call({ getConnection: async () => table.conn, transactionConnection: null },
                map, TIP)
        }

        // A venue chain database holding the standing node's record, made by the standing node's boot.
        async function copiedStandingDb() {
            const table = eventsTable()
            await boot(table, gateMap({}))
            table.sql = []
            return table
        }

        function venueOn(table, opts) {
            const venue = new AttestMirrorVenue(Object.assign({ label: 'gate', hubDb: DB }, opts || {}))
            venue['_conn'] = table.conn
            return venue
        }

        const ix = (i) => ({ index: i, indexerDbName: 'XChain_AM_MVH_gate_Ixr' + i })

        it('re-records the chain-response row so the original refusal (0 -> 9999999999 at tip 243) now boots', async () => {
            const venueMap = gateMap({ [CHAIN_RESPONSE_ENV]: '9999999999' })
            const before = await copiedStandingDb()
            await assert.rejects(boot(before, venueMap), (e) => e.message.startsWith(
                'consensus gate height moved at or below applied tip 243: ' + KEY + ' (0 -> 9999999999). ') ||
                assert.fail('not the live refusal: ' + e.message))

            const table = await copiedStandingDb()
            const standing = table.rows.map((r) => Object.assign({}, r))
            await venueOn(table)['_rerecordChainResponseGate'](ix(0))
            const changed = table.rows.filter((r, i) => r.data !== standing[i].data)
            assert.deepStrictEqual(changed.map((r) => r.data), [JSON.stringify([KEY, 9999999999])])
            assert.ok(table.rows.every((r) => r.witness_hash !== standing[0].witness_hash), 'one new batch witness')
            assert.strictEqual(new Set(table.rows.map((r) => r.witness_hash)).size, 1)
            await boot(table, venueMap)
        })

        it('writes a batch witness the indexer\'s own record decoder accepts, and a tampered row still fails it', async () => {
            const table = await copiedStandingDb()
            await venueOn(table)['_rerecordChainResponseGate'](ix(0))
            const tampered = eventsTable()
            tampered.rows = table.rows.map((r) => Object.assign({}, r))
            const row = tampered.rows.find((r) => r.code === 'CONSENSUS_GATE_HEIGHT' && !r.data.includes(KEY))
            row.data = JSON.stringify([JSON.parse(row.data)[0], 1])
            await assert.rejects(boot(tampered, gateMap({ [CHAIN_RESPONSE_ENV]: '9999999999' })), /failed its batch witness/)
            // The rewritten record decodes, and its height is the one a later boot is checked against.
            await assert.rejects(boot(table, gateMap({})), (e) =>
                e.message.includes('applied tip 243: ' + KEY + ' (9999999999 -> 0). ') || assert.fail(e.message))
        })

        for (const lever of ['243', '200']) {
            it('still refuses a barrier lever armed at ' + lever + ', at or below the copied tip, on the other copied gates', async () => {
                const table = await copiedStandingDb()
                const venue = venueOn(table, { indexerEnv: { 0: { [LEVER_ENV]: lever } } })
                await venue['_rerecordChainResponseGate'](ix(0))
                const venueMap = gateMap({ [CHAIN_RESPONSE_ENV]: '9999999999', [LEVER_ENV]: lever })
                await assert.rejects(boot(table, venueMap), (e) => {
                    assert.match(e.message, /^consensus gate height moved at or below applied tip 243: /)
                    assert.match(e.message, /mirror_admission_activation\.MIRROR_ADMISSION_ACTIVATION \(null -> /)
                    assert.match(e.message, /ANCHOR_ATTEST_BARRIER_ACTIVATION/)
                    assert.ok(!e.message.includes(KEY), 'the chain-response row was re-recorded: ' + e.message)
                    return true
                })
            })
        }

        it('serves a barrier lever armed above the copied tip', async () => {
            const table = await copiedStandingDb()
            await venueOn(table, { indexerEnv: { 0: { [LEVER_ENV]: '244' } } })['_rerecordChainResponseGate'](ix(0))
            await boot(table, gateMap({ [CHAIN_RESPONSE_ENV]: '9999999999', [LEVER_ENV]: '244' }))
        })

        it('re-records every key a named gate variable arms, and still refuses a gate the venue did not name', async () => {
            const regtestGates = { [ROW_ROOT_ENV]: 0, [FOLD_ENV]: 0 }
            const env = { [CHAIN_RESPONSE_ENV]: '9999999999', [ROW_ROOT_ENV]: '0', [FOLD_ENV]: '0' }
            const { REGTEST_ARMING } = require(path.join(src, 'protocol_changes', 'shared_rows.js'))
            const foldKeys = Object.keys(REGTEST_ARMING).filter((k) => REGTEST_ARMING[k].env === FOLD_ENV)
            assert.ok(foldKeys.length > 1, 'the fold variable arms several keys')

            const named = await copiedStandingDb()
            await assert.rejects(boot(await copiedStandingDb(), gateMap(env)), /gate height moved at or below applied tip/)
            await venueOn(named, { regtestGates })['_rerecordChainResponseGate'](ix(0))
            const heights = Object.fromEntries(named.rows.filter((r) => r.code === 'CONSENSUS_GATE_HEIGHT').map((r) => JSON.parse(r.data)))
            for (const key of foldKeys) assert.strictEqual(heights[key], 0, key)
            assert.strictEqual(heights['anchor_row_root_activation.ANCHOR_ROW_ROOT_ACTIVATION'], 0)
            await boot(named, gateMap(env))

            const partial = await copiedStandingDb()
            await venueOn(partial, { regtestGates: { [ROW_ROOT_ENV]: 0 } })['_rerecordChainResponseGate'](ix(0))
            await assert.rejects(boot(partial, gateMap(env)), /ANCHOR_FOLD_ACTIVATION/)
        })

        it('gives hubs and indexers one gate map, passes it to an attached venue, and refuses a value no reader takes', () => {
            const { attachedCoinVenueOpts, resolveRegtestGates } = require('../../helpers/attestMirrorVenue')
            const venue = new AttestMirrorVenue({ label: 'gate', hubDb: DB, regtestGates: { [ROW_ROOT_ENV]: 0 } })
            assert.strictEqual(venue['_indexerExtraEnv'](0)[ROW_ROOT_ENV], '0')
            venue.hubs = [{ index: 0 }]
            assert.deepStrictEqual(attachedCoinVenueOpts(venue, { coin: 'dogecoin' }).regtestGates, { [ROW_ROOT_ENV]: '0' })
            assert.strictEqual(resolveRegtestGates({}), null)
            for (const bad of [{ [ROW_ROOT_ENV]: 'armed' }, { PATH: 0 }, { [CHAIN_RESPONSE_ENV]: 0 }, []]) {
                assert.throws(() => resolveRegtestGates(bad), /attestMirrorVenue: /)
            }
            assert.throws(() => new AttestMirrorVenue({ label: 'gate', hubDb: DB, regtestGates: { XC_NO_SUCH_GATE: 0 } })['_armedGates'](0),
                /arms no gate from XC_NO_SUCH_GATE/)
        })

        it('leaves a venue indexer\'s own record untouched, so a reuse is a no-op', async () => {
            const table = eventsTable()
            await boot(table, gateMap({ [CHAIN_RESPONSE_ENV]: '9999999999' }))
            const own = JSON.stringify(table.rows)
            table.sql = []
            await venueOn(table)['_rerecordChainResponseGate'](ix(0))
            assert.strictEqual(JSON.stringify(table.rows), own)
            assert.strictEqual(table.sql.length, 1)
            assert.match(table.sql[0], /^SELECT code, data, witness_hash FROM `XChain_AM_MVH_gate_Ixr0`\.events WHERE code IN \(\?, \?\) ORDER BY id$/)
        })

        it('reads the height from the final spawn env: a per-index overlay wins, and null sends nothing', async () => {
            const table = await copiedStandingDb()
            const venue = venueOn(table, { indexerEnv: { 1: { [CHAIN_RESPONSE_ENV]: '500' } } })
            assert.strictEqual(venue['_indexerExtraEnv'](1)[CHAIN_RESPONSE_ENV], '500')
            await venue['_rerecordChainResponseGate'](ix(1))
            assert.ok(table.rows.some((r) => r.data === JSON.stringify([KEY, 500])))
            await boot(table, gateMap({ [CHAIN_RESPONSE_ENV]: '500' }))

            const committed = await copiedStandingDb()
            await venueOn(committed, { chainResponseActivation: null })['_rerecordChainResponseGate'](ix(0))
            const inert = await copiedStandingDb()
            await venueOn(inert, { chainResponseActivation: null, indexerEnv: { 0: { [CHAIN_RESPONSE_ENV]: 'off' } } })[
                '_rerecordChainResponseGate'](ix(0))
            assert.deepStrictEqual([committed.sql, inert.sql], [[], []])
        })

        it('leaves a record that fails its own witness, or lacks the key, as found', () => {
            const rows = [
                { code: 'CONSENSUS_GATE_HEIGHT', data: JSON.stringify([KEY, 0]), witness_hash: 'a'.repeat(64) },
                { code: 'CONSENSUS_GATE_BOOT', data: JSON.stringify({ applied_tip: TIP, count: 1 }), witness_hash: 'a'.repeat(64) }
            ]
            assert.strictEqual(planGateRowRewrite(rows, KEY, 9999999999, canonical), null)
            assert.strictEqual(planGateRowRewrite([], KEY, 9999999999, canonical), null)
            assert.strictEqual(planGateRowRewrite(rows, 'other.KEY', 9999999999, canonical), null)
        })

        it('re-records after a seed, a template copy and a reuse, and never on a replay venue', async () => {
            const paths = { seed: { reuse: false }, copy: { reuse: false, template: 'XChain_AM_MVH_gate_Ixr0' }, reuse: { reuse: true } }
            for (const [name, o] of Object.entries(paths)) {
                const order = []
                const venue = venueOn({ conn: { query: async () => [] } })
                venue['_reuseChainDbIfMatching'] = async () => { order.push('reuse'); return o.reuse }
                venue['_seedChainDbFromStanding'] = async () => { order.push('seed') }
                venue['_copyChainDbWithinVenue'] = async () => { order.push('copy') }
                venue['_rerecordChainResponseGate'] = async () => { order.push('rerecord') }
                await venue['_cloneChainDbFromStanding'](ix(1), o.template)
                assert.deepStrictEqual(order, name === 'reuse' ? ['reuse', 'rerecord'] : ['reuse', name, 'rerecord'], name)
            }
            const replay = venueOn({ conn: { query: async () => [] } }, { replayChain: true })
            replay['_rerecordChainResponseGate'] = async () => { throw new Error('a replay ledger is its own record') }
            await replay['_cloneChainDbFromStanding'](ix(0))
        })
    })

    it('refuses an unsafe template name before connecting', async () => {
        const venue = new AttestMirrorVenue({ label: 'prep', hubDb: DB })
        venue['_createChainDbConnection'] = async () => { throw new Error('connected') }
        await assert.rejects(venue['_copyChainDbWithinVenue']('bad name; DROP', { index: 1, indexerDbName: 'XChain_AM_MVH_prep_Ixr1' }),
            /database name/i)
    })
})

describe('attestMirrorVenue: coin codes', function () {
    it('maps the three chains the venue can index', () => {
        assert.strictEqual(coinCode('bitcoin'),  'BTC')
        assert.strictEqual(coinCode('litecoin'), 'LTC')
        assert.strictEqual(coinCode('dogecoin'), 'DOGE')
    })
})

describe('attestMirrorVenue: the per-hub code root (BF6 mixed-version seam)', function () {
    // The venue's own root is the one tree guaranteed to hold xchain-hub/src/api.js
    // here, so it doubles as the "other" root: identity of VALUE is what is asserted,
    // and a second real tree is the rail lane's to supply.
    const fs   = require('fs')
    const os   = require('os')
    const path = require('path')
    const { AttestMirrorVenue, resolveRepoRoot, resolveHubRepoRoots } = require('../../helpers/attestMirrorVenue')
    const ROOT = resolveRepoRoot(undefined, {})

    it('gives every hub the venue root when nothing is overridden (default identity)', () => {
        assert.deepStrictEqual(resolveHubRepoRoots(undefined, 3, ROOT), [ROOT, ROOT, ROOT])
        assert.deepStrictEqual(resolveHubRepoRoots(null, 2, ROOT), [ROOT, ROOT])
        assert.deepStrictEqual(resolveHubRepoRoots({}, 2, ROOT), [ROOT, ROOT])
        const venue = new AttestMirrorVenue({ label: 'hubroots', hubCount: 2 })
        assert.deepStrictEqual(venue.hubRepoRoots, [venue.repoRoot, venue.repoRoot])
        assert.strictEqual(venue.hubRepoRoot(1), venue.repoRoot)
    })

    it('overrides ONE hub and leaves the others on the venue root', () => {
        // A path spelled differently but resolving to the same tree proves the entry is
        // resolved rather than copied, without needing a second checkout.
        const spelled = path.join(ROOT, 'xchain-hub', '..')
        const roots = resolveHubRepoRoots({ 1: spelled }, 3, '/venue/default')
        assert.deepStrictEqual(roots, ['/venue/default', ROOT, '/venue/default'])
        const venue = new AttestMirrorVenue({ label: 'hubroots', hubCount: 3, hubRepoRoots: { 2: spelled } })
        assert.strictEqual(venue.hubRepoRoot(2), ROOT)
        assert.strictEqual(venue.hubRepoRoot(0), venue.repoRoot)
        assert.strictEqual(venue.hubRepoRoot(1), venue.repoRoot)
    })

    it('refuses a root with no hub entry point BEFORE any spawn, and an index the venue has no hub for', () => {
        assert.throws(() => resolveHubRepoRoots({ 0: os.tmpdir() }, 2, ROOT), /has no xchain-hub\/src\/api\.js/)
        assert.throws(() => new AttestMirrorVenue({ label: 'hubroots', hubCount: 2, hubRepoRoots: { 0: os.tmpdir() } }),
            /hubRepoRoots\[0\]/)
        assert.throws(() => resolveHubRepoRoots({ 5: ROOT }, 2, ROOT), /names hub 5 but the venue has 2 hubs/)
        assert.throws(() => resolveHubRepoRoots('/some/root', 2, ROOT), /must be \{index: root\} or an array/)
        assert.throws(() => new AttestMirrorVenue({ label: 'hubroots', hubCount: 2 }).hubRepoRoot(7), /no hub 7/)
    })

    it('moves a stopped hub to another tree and environment, and refuses a running, unknown or attached one', () => {
        const spelled = path.join(ROOT, 'xchain-hub', '..')
        const venue = new AttestMirrorVenue({
            label: 'hubroots', hubCount: 2, hubRepoRoots: { 0: ROOT }, hubEnv: { 0: { KEPT: 'a', MOVED: 'a' } }
        })
        venue.hubs = [{ index: 0, proc: null }, { index: 1, proc: {} }]
        venue.setHubRepoRoot(0, spelled)
        assert.strictEqual(venue.hubRepoRoot(0), ROOT)
        venue.setHubEnv(0, { MOVED: 'b' })
        assert.deepStrictEqual(venue.hubEnv[0], { KEPT: 'a', MOVED: 'b' })
        assert.throws(() => venue.setHubRepoRoot(0, os.tmpdir()), /has no xchain-hub\/src\/api\.js/)
        assert.strictEqual(venue.hubRepoRoot(0), ROOT, 'a refused tree replaced the recorded one')
        assert.throws(() => venue.setHubRepoRoot(1, ROOT), /stop hub 1 before you change the source tree/)
        assert.throws(() => venue.setHubEnv(1, { A: 'b' }), /stop hub 1 before you change the environment/)
        assert.throws(() => venue.setHubEnv(7, { A: 'b' }), /no hub 7/)
        venue.attachHubs = true
        assert.throws(() => venue.setHubEnv(0, { A: 'b' }), /belongs to the owner venue/)
    })

    it('has no effect on the indexers, which keep the venue root', () => {
        const venue = new AttestMirrorVenue({ label: 'hubroots', hubCount: 2, indexerCount: 2, hubRepoRoots: { 0: ROOT } })
        assert.strictEqual(venue.repoRoot, ROOT)
        assert.ok(fs.existsSync(path.join(venue.repoRoot, 'xchain-indexer', 'src', 'api.js')))
        // The indexer spawn reads `this.repoRoot` and nothing else; the source is pinned
        // so a later edit that routes indexers through the hub selector reddens here.
        const src = fs.readFileSync(require.resolve('../../helpers/attestMirrorVenue'), 'utf8')
        assert.ok(/this\['_spawn'\]\('indexer' \+ i, path\.join\(this\.repoRoot, 'xchain-indexer', 'src', 'api\.js'\)/.test(src),
            'the indexer spawn no longer reads this.repoRoot directly')
        assert.ok(/this\['_spawn'\]\('hub' \+ i, path\.join\(this\.hubRepoRoot\(i\), 'xchain-hub', 'src', 'api\.js'\)/.test(src),
            'the hub spawn does not read hubRepoRoot(i)')
    })
})

describe('attestMirrorVenue: the second-coin venue (BF8, R6 (a))', function () {
    const { AttestMirrorVenue, attachedCoinVenueOpts, secondCoinHubEnv } = require('../../helpers/attestMirrorVenue')
    // A "started" owner is one with hubs and a hubDb; nothing here spawns, so the two
    // are stood in by the shapes start() would leave behind.
    function startedOwner () {
        const owner = new AttestMirrorVenue({ label: 'bf8', hubCount: 2, indexerCount: 2 })
        owner.hubs = [{ index: 0, apiUrl: 'http://127.0.0.1:1' }, { index: 1, apiUrl: 'http://127.0.0.1:2' }]
        owner.hubDb = { host: '127.0.0.1', port: '13306', user: 'u', pass: 'p' }
        return owner
    }

    it('pins the three attach-mode halves to the owner: its hubs, its hubDb, its repoRoot, and no env credential', () => {
        const owner = startedOwner()
        const o = attachedCoinVenueOpts(owner, { coin: 'litecoin', indexerCount: 2 })
        assert.strictEqual(o.attachHubs, owner.hubs)
        assert.strictEqual(o.hubDb, owner.hubDb)
        assert.strictEqual(o.repoRoot, owner.repoRoot)
        assert.strictEqual(o.useEnvDecoderCredential, false)
        assert.strictEqual(o.coin, 'litecoin')
        assert.strictEqual(o.network, owner.network)
        assert.strictEqual(o.indexerCount, 2)
        assert.strictEqual(o.label, 'bf8ltc')
        // The options build a real attached venue: no hubs of its own, the owner's count.
        const attached = new AttestMirrorVenue(o)
        assert.strictEqual(attached.attachHubs, owner.hubs)
        assert.strictEqual(attached.hubCount, 2)
        assert.strictEqual(attached.useEnvDecoderCredential, false)
        assert.strictEqual(attached.repoRoot, owner.repoRoot)
    })

    it('lets a leg add options but never lets them undo a pinned half', () => {
        const owner = startedOwner()
        const o = attachedCoinVenueOpts(owner, { coin: 'dogecoin', label: 'x',
            venue: { useEnvDecoderCredential: true, hubDb: null, indexerEnv: { 0: { A: '1' } }, freshIndexers: true } })
        assert.strictEqual(o.useEnvDecoderCredential, false)
        assert.strictEqual(o.hubDb, owner.hubDb)
        assert.deepStrictEqual(o.indexerEnv, { 0: { A: '1' } })
        assert.strictEqual(o.freshIndexers, true)
        assert.strictEqual(o.indexerCount, 1)
        assert.strictEqual(o.label, 'x')
    })

    it('refuses an unstarted owner, a missing coin and the owner\'s own coin', () => {
        const unstarted = new AttestMirrorVenue({ label: 'bf8' })
        assert.throws(() => attachedCoinVenueOpts(unstarted, { coin: 'litecoin' }), /STARTED owner venue/)
        const noDb = startedOwner(); noDb.hubDb = null
        assert.throws(() => attachedCoinVenueOpts(noDb, { coin: 'litecoin' }), /no hubDb to share/)
        assert.throws(() => attachedCoinVenueOpts(startedOwner(), {}), /needs the second coin/)
        assert.throws(() => attachedCoinVenueOpts(startedOwner(), { coin: 'bitcoin' }), /owner venue's own coin/)
        assert.throws(() => attachedCoinVenueOpts(startedOwner(), { coin: 'BTC' }), /owner venue's own coin/)
    })

    it('spells the hub\'s per-coin indexer URL key the way resolveIndexerUrl reads it, and refuses a non-URL', () => {
        assert.deepStrictEqual(secondCoinHubEnv('litecoin', 'http://10.0.0.5:3224'), { LTC_INDEXER_API_URL: 'http://10.0.0.5:3224' })
        assert.deepStrictEqual(secondCoinHubEnv('DOGE', 'https://h:1'), { DOGE_INDEXER_API_URL: 'https://h:1' })
        assert.throws(() => secondCoinHubEnv('litecoin', ''), /needs an http\(s\) indexer URL for LTC/)
        assert.throws(() => secondCoinHubEnv('litecoin', '10.0.0.5:3224'), /needs an http\(s\) indexer URL/)
    })
})

describe('attestMirrorVenue waitForChildBoot', () => {
    const { waitForChildBoot, BOOT_WAIT_MS } = require('../../helpers/attestMirrorVenue')

    it('gives a slow disk room: the boot bound is far above the 163 s a hub took there', () => {
        assert.ok(BOOT_WAIT_MS >= 600_000, 'BOOT_WAIT_MS is ' + BOOT_WAIT_MS)
    })

    it('returns as soon as a live child answers', async () => {
        const proc = { exitCode: null }
        let polls = 0
        const res = await waitForChildBoot(proc, () => ({ ok: ++polls >= 3 }), { intervalMs: 1 })
        assert.strictEqual(res.ok, true)
        assert.strictEqual(res.dead, false)
        assert.strictEqual(polls, 3)
    })

    it('ends the wait at once when the child exits, instead of polling it out to the deadline', async () => {
        const proc = { exitCode: null }
        let polls = 0
        const started = Date.now()
        const res = await waitForChildBoot(proc, () => {
            if (++polls === 2) proc.exitCode = 1
            return { ok: false }
        }, { intervalMs: 1 })
        assert.strictEqual(res.ok, false)
        assert.strictEqual(res.dead, true)
        assert.strictEqual(polls, 2)
        assert.ok(Date.now() - started < 5_000, 'waited ' + (Date.now() - started) + 'ms')
    })

    it('reports a live child that never answers as a timeout, not a death', async () => {
        const res = await waitForChildBoot({ exitCode: null }, () => ({ ok: false }), { timeoutMs: 20, intervalMs: 5 })
        assert.strictEqual(res.ok, false)
        assert.strictEqual(res.dead, false)
        assert.ok(res.waitedMs >= 20)
    })
})
