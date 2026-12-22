'use strict'

/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 **********************************************************************
 * MIXED FLEET, ABANDONED ROUNDS AND CONFIG RETRY. A fleet of previous-release
 * hubs and candidate hubs on regtest drives the transition from config view
 * change to abandon-and-retry:
 *
 *   1. a baseline config round commits identically on every hub;
 *   2. the hub that led it is stopped, and one live previous-release hub is
 *      made to time out a round while every other live hub is frozen;
 *   3. candidate hubs do not initiate or adopt a config view change, the
 *      previous-release votes cannot reach quorum, and no NEW_VIEW is sent;
 *   4. the timed-out old hub re-proposes at a later sequence, resets to view
 *      zero under the existing rule, and the config commits on every live hub;
 *   5. the stopped hub restarts on the same build and converges: the rounds
 *      the fleet commits after its restart land on all five hubs. Nothing
 *      sends a restarted hub the rounds it missed, so the leg logs what it
 *      held for the missed round and asserts convergence on the next ones.
 *
 * Every view line is recorded from the hub processes' output as it arrives.
 * Candidate hubs must remain at view zero after activation even while older
 * peers send VIEW_CHANGE, and no live hub may log a view-change win.
 *
 * This leg is opt-in (its own directory, outside the default attest-mirror
 * globs). It needs the rail's disposable MariaDB and BF6_MIXED_HUB_ROOT, the
 * tree holding the previous release's xchain-hub. Missing either is a failed
 * drive, never a skip. Every wait is bounded.
 ********************************************************************/

const assert = require('assert')
const path = require('path')
const fs = require('fs')

const fixture = require('../helpers/barrierFamilyFixture')
const drive = require('../helpers/barrierFamilyDrive')
const drill = require('../helpers/mirrorDrillFixture')
const { until } = require('../helpers/mirrorDrillWaits')
const { coinCode } = require('../../helpers/attestMirrorVenue')
const leg = require('../helpers/viewChangeLeg')

const BUILD_ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const PREV_ROOT_ENV = 'BF6_MIXED_HUB_ROOT'
const HUB_COUNT = 5
// Short enough that a frozen hub is thawed before its peers' 30 s ping sweep
// can drop it, long enough for a config round on a busy venue.
const PBFT_TIMEOUT_MS = 10 * 1000
const RPC_TIMEOUT_MS = PBFT_TIMEOUT_MS + 20 * 1000
const ROUND_COMMIT_MS = 3 * 60 * 1000
const VIEW_SETTLE_MS = 5 * 1000
const FOLLOW_MS = 60 * 1000
const FINAL_ROUND_TRIES = 3

function previousRoot () {
    const raw = process.env[PREV_ROOT_ENV]
    assert.ok(raw, 'FAILED DRIVE (not a skip): ' + PREV_ROOT_ENV + ' names the tree holding the previous release\'s xchain-hub')
    const root = path.resolve(raw)
    assert.ok(fs.existsSync(path.join(root, 'xchain-hub', 'src', 'api.js')), root + ' has no xchain-hub/src/api.js')
    assert.notStrictEqual(root, BUILD_ROOT, PREV_ROOT_ENV + ' names the build root itself; the fleet would not be mixed')
    return root
}

/** `count` seated identities the harness can sign for. */
async function seatedIdentities (count) {
    const reading = await drill.readSeatedAttestationSet({})
    const known = drill['_knownSignerSeeds']()
    const signable = reading.set.pubkeys.filter((pk) => known.has(pk))
    assert.ok(signable.length >= count, 'FAILED DRIVE (not a skip): only ' + signable.length + ' of the ' + reading.set.pubkeys.length +
        ' seated key(s) have a seed this harness holds; the fleet needs ' + count)
    return signable.slice(0, count).map((pk) => ({ pubkeyHex: pk, privkeyHex: known.get(pk).seedHex }))
}

const allHubs = () => Array.from({ length: HUB_COUNT }, (_, i) => i)

async function readHeld (ctx, hubIndex, round) {
    const hub = ctx.venue.hubs[hubIndex]
    const rows = await drill.queryVenueDb(ctx.venue, hub.dbName,
        'SELECT param_value FROM configs WHERE module = ? AND param_name = ?', [round.read.module, round.read.param])
    const values = rows.map((r) => String(r.param_value))
    return values.includes(round.read.value) ? round.read.value : values[0]
}

function nextRound (ctx) {
    ctx.rounds++
    return leg.roundConfig(coinCode(ctx.venue.coin), ctx.venue.network, String(700000 + ctx.rounds))
}

function sendRound (ctx, round) {
    return (i) => ctx.venue.hubs[i].connector['_call'](
        { jsonrpc: '2.0', id: Date.now(), method: 'updateconfig', params: { config: round.config } }, RPC_TIMEOUT_MS)
}

// The caller can route a recovery proposal through one selected live hub while
// the held-value check still covers the whole live fleet.
async function commitRound (ctx, live, label, offered = live) {
    const round = nextRound(ctx)
    const sent = await leg.submitRound({
        live: offered, send: sendRound(ctx, round), passes: HUB_COUNT,
    })
    const held = await leg.waitHeldEverywhere({
        hubs: live, read: (i) => readHeld(ctx, i, round), value: round.read.value, timeoutMs: ROUND_COMMIT_MS, intervalMs: 1500,
    })
    ctx.committed = round
    console.log('VC ' + label + ': hub ' + sent.hub + ' led after ' + sent.attempts + ' attempt(s); previous-release stalls ' +
        JSON.stringify(sent.stalls) + '; ' + live.length + ' hub(s) hold ' + round.read.value + ' ' + JSON.stringify(held.values))
    return sent.hub
}

function recordHub (ctx, i) {
    ctx.recorders[i] = leg.attachViewRecorder(ctx.venue.hubs[i].proc, leg.createViewRecorder())
}

const recorded = (ctx) => Object.fromEntries(allHubs().map((i) => [i, ctx.recorders[i] ? ctx.recorders[i].snapshot() : []]))

async function stallOnce (ctx, hub) {
    const round = nextRound(ctx)
    const stalled = await leg.driveStalledRound({ hub, send: sendRound(ctx, round), maxAttempts: 2 * HUB_COUNT })
    return Object.assign({ round }, stalled)
}

function registerBaseline (ctx) {
    it('precondition: the previous-release tree differs from the build root, and the fleet is mixed', function () {
        ctx.prevRoot = previousRoot()
        const roots = leg.previousReleaseRoots(HUB_COUNT, ctx.prevRoot)
        assert.deepStrictEqual(Object.keys(roots).map(Number), [1, 3], 'hubs 1 and 3 run the previous release')
        ctx.roots = roots
    })

    it('live: a baseline config round commits identically on every hub of the mixed fleet', async function () {
        assert.ok(ctx.roots, 'the precondition did not run')
        const identities = await seatedIdentities(HUB_COUNT)
        ctx.hubKeys = identities.map((id) => id.pubkeyHex)
        const built = fixture.buildFamilyVenue({
            repoRoot: BUILD_ROOT, label: 'vcmix', hubRepoRoots: ctx.roots,
            venue: { hubCount: HUB_COUNT, indexerCount: 1, identities, freshIndexers: true,
                hubExtraEnv: { PBFT_TIMEOUT: String(PBFT_TIMEOUT_MS) } },
        })
        ctx.venue = built.venue
        console.log('VC EVIDENCE ' + JSON.stringify(Object.assign(built.evidence, { previousRoot: ctx.prevRoot, previousHubs: Object.keys(ctx.roots) })))
        const up = await ctx.venue.start()
        assert.ok(up, 'FAILED DRIVE (not a skip): the mixed venue did not come up: ' + String(ctx.venue.unavailable))
        for (const i of allHubs()) {
            assert.strictEqual(ctx.venue.hubRepoRoot(i), ctx.roots[i] || ctx.venue.repoRoot, 'hub ' + i + ' runs from the wrong tree')
            recordHub(ctx, i)
        }
        ctx.led = await commitRound(ctx, allHubs(), 'baseline')
    })
}

const judgeNow = (ctx) => leg.judgeViewChange({ before: ctx.before, after: recorded(ctx), live: ctx.live })

async function forceLegacyTimeouts (ctx) {
    const legacy = ctx.live.filter((i) => Boolean(ctx.roots[i]))
    assert.ok(legacy.length > 0, 'the stopped leader left no previous-release hub to exercise')
    const hub = legacy[0]
    // Freeze every other live hub, so the stall holds whatever the stake split:
    // the driven hub alone can never reach a config quorum.
    const frozen = ctx.live.filter((i) => i !== hub)
    assert.ok(frozen.length > 0, 'no second live hub can hold quorum off')
    const thaw = []
    try {
        for (const i of frozen) { ctx.venue.freezeHub(i); thaw.push(i) }
        return [await stallOnce(ctx, hub)]
    } finally {
        for (const i of thaw) ctx.venue.unfreezeHub(i)
    }
}

function registerViewChange (ctx) {
    it('live: candidate hubs abandon proof-less view change and a later sequence remains available', async function () {
        assert.ok(ctx.led !== null, 'the baseline round did not run')
        ctx.before = recorded(ctx)
        await ctx.venue.stopHub(ctx.led)
        ctx.live = allHubs().filter((i) => i !== ctx.led)
        ctx.stalls = await forceLegacyTimeouts(ctx)
        assert.strictEqual(ctx.stalls.length, 1)
        const settled = await until(async () => {
            const judged = judgeNow(ctx)
            return { ok: ctx.stalls.every((stall) => judged.byHub[stall.hub].fresh.some(
                (event) => event.kind === 'initiated' && event.seq === stall.seq)) }
        }, VIEW_SETTLE_MS, 250)
        assert.ok(settled.ok, 'previous-release timeout votes were not recorded')
        const judged = judgeNow(ctx)
        assert.deepStrictEqual(judged.leaders, [], 'a live hub completed a retired config view change')
        for (const hub of ctx.live.filter((i) => !ctx.roots[i])) {
            const kinds = judged.byHub[hub].fresh.map((event) => event.kind)
            assert.deepStrictEqual(kinds, [], 'candidate hub ' + hub + ' changed view: ' + JSON.stringify(kinds))
        }
        ctx.abandoned = true
    })

    it('live: with the leader stopped, the engine completes a view change every live hub agrees on, with no stuck NEW_VIEW', async function () {
        const judged = judgeNow(ctx)
        assert.ok(ctx.abandoned, 'the gated abandonment check did not run')
        assert.strictEqual(judged.view, 0, 'the mixed fleet advanced to a proof-less config view')
        assert.deepStrictEqual(leg.ignoredSince(ctx.before, recorded(ctx), ctx.live), [],
            'a live hub received a NEW_VIEW after retirement')
    })

    it('live: one more config round commits identically on every live hub after the view change', async function () {
        assert.ok(ctx.live.length === HUB_COUNT - 1, 'the stop did not run')
        await commitRound(ctx, ctx.live, 'post abandonment', [ctx.stalls[0].hub])
        const judged = judgeNow(ctx)
        assert.deepStrictEqual(judged.leaders, [], 'a later config round revived config view change')
    })
}

// A restarted hub reloads its own last applied sequence and nothing sends it the
// rounds it missed, so it converges by following later rounds. Those are offered
// only to the hubs that stayed up: a slot the restarted hub leads is behind the
// fleet and is refused as stale. A round it missed while reconnecting is
// followed by another, within a bound.
async function convergeRestarted (ctx) {
    let held = null
    for (let t = 1; t <= FINAL_ROUND_TRIES; t++) {
        await commitRound(ctx, ctx.live, 'final ' + t + ', offered by the hubs that stayed up')
        const round = ctx.committed
        const seen = await until(async () => {
            held = await readHeld(ctx, ctx.led, round)
            return { ok: held === round.read.value }
        }, FOLLOW_MS, 2000)
        if (seen.ok) return { ok: true, tries: t, value: held }
    }
    return { ok: false, tries: FINAL_ROUND_TRIES, value: held }
}

function registerCatchUp (ctx) {
    it('live: the stopped hub restarts on its own build and converges with every hub on the rounds that follow', async function () {
        assert.ok(ctx.abandoned, 'the abandonment check did not pass')
        const missed = ctx.committed
        await ctx.venue.startHub(ctx.led)
        recordHub(ctx, ctx.led)
        assert.strictEqual(ctx.venue.hubRepoRoot(ctx.led), ctx.roots[ctx.led] || ctx.venue.repoRoot, 'the hub came back on a different build')
        console.log('VC restart: hub ' + ctx.led + ' holds ' + (await readHeld(ctx, ctx.led, missed)) + ' for the round it missed (' +
            missed.read.value + ')')
        const converged = await convergeRestarted(ctx)
        assert.ok(converged.ok, 'hub ' + ctx.led + ' followed none of ' + converged.tries + ' rounds the fleet committed after its restart; held ' +
            converged.value + '\n' + ctx.venue.logTail('hub' + ctx.led).slice(-2500))
        console.log('VC restart: hub ' + ctx.led + ' converged after ' + converged.tries + ' round(s)')
        const before = Object.assign({}, ctx.before, { [ctx.led]: [] })
        const stuck = leg.ignoredSince(before, recorded(ctx), allHubs())
        assert.deepStrictEqual(stuck, [], 'hub(s) ' + stuck.join(',') + ' ignored a NEW_VIEW after the stop')
    })
}

describe('mixed fleet: a forced view change, config rounds commit identically, the stopped hub converges', function () {
    this.timeout(drive.LEG_FLOOR_MS)

    const ctx = { venue: null, prevRoot: null, roots: null, hubKeys: null, led: null, plan: null, before: null,
        live: [], rounds: 0, recorders: {}, abandoned: false, committed: null, stalls: [] }

    after(async function () {
        if (ctx.venue) await ctx.venue.stop()
    })

    registerBaseline(ctx)
    registerViewChange(ctx)
    registerCatchUp(ctx)
})
