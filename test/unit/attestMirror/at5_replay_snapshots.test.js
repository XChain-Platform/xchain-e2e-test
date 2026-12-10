// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')

// Loading the drill runs its dotenv.config(), which would hand a checkout's .env ports
// to every later unit case; the keys it adds are dropped again once the require returns.
const envKeysBeforeDrill = new Set(Object.keys(process.env))
const {
    planAnchors, waitForReplayAttestationSnapshots, snapshotWaitHook,
} = require('../../attestMirror/helpers/at5ReplaySnapshots')
const { replayVenueOpts, btcReplayVenueOpts } = require('../../attestMirror/at5_batch_replay.test/chain_only_replay.test.js')
const { AttestMirrorVenue, buildHubEnv } = require('../../helpers/attestMirrorVenue')
for (const key of Object.keys(process.env)) if (!envKeysBeforeDrill.has(key)) delete process.env[key]

const rows = (...blocks) => blocks.map((b) => ({ snapshot_block: b }))

function clock () {
    let t = 0
    return { now: () => t, sleep: async (ms) => { t += ms } }
}

describe('AT5 chain-only replay: keyless hub', function () {
    it('boots the replay hub keyless and holds the indexer back on the snapshot wait', function () {
        const live = new AttestMirrorVenue({ label: 'live' })
        const opts = replayVenueOpts({ venue: live })

        assert.deepStrictEqual(opts.keylessHubs, [0])
        assert.strictEqual(typeof opts.beforeIndexers, 'function')
        const venue = new AttestMirrorVenue(opts)
        assert.ok(venue.keylessHubs.has(0))
        assert.strictEqual(venue.beforeIndexers, opts.beforeIndexers)
    })

    it('leaves a keyless hub with no signing key and a keyed hub with one', function () {
        const spec = {
            db: { host: 'h', port: '1', user: 'u', pass: 'p' }, dbName: 'd', apiPort: 1, p2pPort: 2,
            proxyPort: 3, network: 'regtest', oracleEpochStart: 1,
        }

        const keyless = buildHubEnv(Object.assign({ keyless: true }, spec))
        const keyed = buildHubEnv(Object.assign({ privkeyHex: 'ab'.repeat(32) }, spec))

        assert.strictEqual('SIGNING_PRIVKEY_SECRET' in keyless, false)
        assert.strictEqual(keyed.SIGNING_PRIVKEY_SECRET, 'ab'.repeat(32))
        assert.throws(() => buildHubEnv(spec), /privkeyHex/)
    })

})

describe('AT5 chain-only replay: attached BTC replay prices', function () {
    function ownerReplay () {
        const owner = new AttestMirrorVenue(replayVenueOpts({ venue: new AttestMirrorVenue({ label: 'live' }) }))
        owner.hubs = [{ index: 0, apiUrl: 'http://127.0.0.1:1', dbName: 'at5chain_Hub0' }]
        owner.hubDb = { host: '127.0.0.1', port: '13306', user: 'u', pass: 'p' }
        return owner
    }

    it('seeds the attached BTC replay hub with the pairs the venue price barrier waits for', async function () {
        const owner = ownerReplay()
        const btc = new AttestMirrorVenue(btcReplayVenueOpts(owner))
        const written = []
        btc.hubs = btc.attachHubs.slice()
        btc['_conn'] = { query: async (sql, args) => { written.push({ sql, args }) } }

        assert.strictEqual(btc.seedAttachedHubPrices, true)
        await btc['_seedHubPrices']()

        const pairs = new Set(written.map((w) => w.args[1]))
        assert.deepStrictEqual([...pairs].sort(), ['BTC/USD', 'XCHAIN/USD'])
        assert.ok(written.every((w) => w.sql.includes('at5chain_Hub0')))
    })
})

describe('AT5 chain-only replay: snapshot wait', function () {
    it('splits live anchors at the derivation lookback', function () {
        const plan = planAnchors(rows(100, 282, 282, 300), 144)

        assert.deepStrictEqual(plan, { reachable: [282, 300], unreachable: [100] })
    })

    it('returns once the replay hub holds every live anchor', async function () {
        const c = clock()
        let reads = 0
        const got = await waitForReplayAttestationSnapshots({
            readLive: async () => rows(282),
            readReplay: async () => (++reads < 3 ? [] : rows(282)),
            timeoutMs: 60000, intervalMs: 1000, now: c.now, sleep: c.sleep,
        })

        assert.deepStrictEqual(got, [282])
        assert.strictEqual(reads, 3)
    })

    it('fails with the missing anchor named when the snapshot never arrives', async function () {
        const c = clock()

        await assert.rejects(waitForReplayAttestationSnapshots({
            readLive: async () => rows(282, 283),
            readReplay: async () => rows(283),
            timeoutMs: 5000, intervalMs: 1000, now: c.now, sleep: c.sleep,
        }), /did not derive attestation snapshot\(s\) at anchor\(s\) 282 within 5000 ms/)
    })

    it('fails at once for an anchor older than the derivation lookback', async function () {
        let replayReads = 0

        await assert.rejects(waitForReplayAttestationSnapshots({
            readLive: async () => rows(10, 282),
            readReplay: async () => { replayReads++; return [] },
            timeoutMs: 5000, now: () => 0, sleep: async () => {},
        }), /anchor\(s\) 10 are older than the 144-block derivation lookback/)
        assert.strictEqual(replayReads, 0)
    })

    it('reads the live hub and the replay hub databases through the supplied reader', async function () {
        const seen = []
        const queryDb = async (venue, db) => { seen.push(db); return rows(282) }
        const live = { hubs: [{ dbName: 'live_hub' }] }
        const replay = { hubs: [{ dbName: 'replay_hub' }] }

        await snapshotWaitHook(live, queryDb)(replay)

        assert.deepStrictEqual(seen, ['live_hub', 'replay_hub'])
    })
})
