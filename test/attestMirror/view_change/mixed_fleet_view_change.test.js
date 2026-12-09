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
 * MIXED FLEET, VIEW CHANGE AND A CONFIG ROUND. A fleet of previous-release hubs
 * and candidate hubs on regtest, where the certified-view, new-proposal view
 * reset and JSON blob schema gates are live from genesis, drives the three
 * things those gates act on:
 *
 *   1. a baseline config round commits identically on every hub;
 *   2. the hub that led it is stopped, and a freeze schedule makes the engine
 *      itself complete a view change: hubs holding more than two thirds of the
 *      stake each time out a round of their own, the rotation successor of the
 *      last voter tallies the quorum, logs the win and broadcasts NEW_VIEW, and
 *      every live hub reaches that view with no NEW_VIEW ignored;
 *   3. one more config round commits identically on every live hub;
 *   4. the stopped hub restarts on the same build and converges: the rounds
 *      the fleet commits after its restart land on all five hubs. Nothing
 *      sends a restarted hub the rounds it missed, so the leg logs what it
 *      held for the missed round and asserts convergence on the next ones.
 *
 * Stopping the leader alone forces no view change: only a proposer whose own
 * round timed out votes, so the next hub simply leads its slot. The schedule and
 * why it works are in helpers/viewChangeLeg.js. Every view line is recorded from
 * the hub processes' output as it arrives, the record is snapshotted before the
 * stop, and the judgement counts only what was logged after it above the
 * highest view logged before it, so an earlier view line can never satisfy it.
 *
 * A previous-release hub elects its slot at its current view and stamps view 0,
 * so after a view change every round it leads is rejected and times out. Those
 * stalls are recorded as evidence and walked past; a stall led by a candidate,
 * or any stall before the view change, fails the leg.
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
const VIEW_SETTLE_MS = 30 * 1000
const LAST_VOTE_TRIES = 3
const LAST_VOTE_WAIT_MS = 15 * 1000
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

/**
 * The set a config round is sized over: every staker with active stake at the
 * buried tip, with no capability filter, read through the same indexer method
 * the hub's weight snapshot calls. Weights are summed per key.
 */
async function federationSet () {
    const reading = await drill.readSeatedAttestationSet({})
    const res = await global.indexerConnector.call('getactivestakeweights', { block_index: reading.buriedBlock })
    assert.ok(res && Array.isArray(res.validators) && res.validators.length > 0, 'FAILED DRIVE (not a skip): getactivestakeweights at ' +
        reading.buriedBlock + ' answered ' + JSON.stringify(res))
    const weights = {}
    for (const v of res.validators) {
        const pk = String(v.pubkey).toLowerCase()
        weights[pk] = (weights[pk] || 0) + Number(v.weight)
    }
    return { block: reading.buriedBlock, keys: Object.keys(weights), weights }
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

// A previous-release hub's stall is walked past only once the view has changed;
// before that, any stall is a real failure.
async function commitRound (ctx, live, label) {
    const round = nextRound(ctx)
    const sent = await leg.submitRound({
        live, send: sendRound(ctx, round), passes: HUB_COUNT, stallOk: (i) => ctx.viewChanged && Boolean(ctx.roots[i]),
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

function stallOnce (ctx, hub) {
    const round = nextRound(ctx)
    return leg.driveStalledRound({ hub, send: sendRound(ctx, round), maxAttempts: 2 * HUB_COUNT })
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

// The last voter may vote again: a frozen hub's peers can drop its sockets, so
// its first vote can land before the mesh is back. A repeat vote is harmless.
async function lastVote (ctx, plan) {
    for (let t = 1; t <= LAST_VOTE_TRIES; t++) {
        const stall = await stallOnce(ctx, plan.last.proposer)
        console.log('VC last vote ' + t + ': hub ' + plan.last.proposer + ' timed out seq ' + stall.seq)
        const seen = await until(async () => ({ ok: judgeNow(ctx).leaders.length > 0 }), LAST_VOTE_WAIT_MS, 500)
        if (seen.ok) return t
    }
    return 0
}

async function forceViewChange (ctx, plan) {
    const frozen = new Set()
    const freeze = (i) => { ctx.venue.freezeHub(i); frozen.add(i) }
    const thaw = (i) => { ctx.venue.unfreezeHub(i); frozen.delete(i) }
    try {
        freeze(plan.first.frozen)
        const first = await Promise.all(plan.first.proposers.map((h) => stallOnce(ctx, h)))
        console.log('VC first votes (hub ' + plan.first.frozen + ' frozen): ' + JSON.stringify(first))
        freeze(plan.last.frozen)
        thaw(plan.first.frozen)
        return await lastVote(ctx, plan)
    } finally {
        for (const i of frozen) thaw(i)
    }
}

function registerViewChange (ctx) {
    it('live: with the leader stopped, the engine completes a view change every live hub agrees on, with no stuck NEW_VIEW', async function () {
        assert.ok(ctx.led !== null, 'the baseline round did not run')
        const federation = await federationSet()
        ctx.plan = leg.planViewChange({ seatedKeys: federation.keys, weights: federation.weights, hubKeys: ctx.hubKeys, stopped: ctx.led })
        console.log('VC plan over the federation at block ' + federation.block + ': ' + JSON.stringify(ctx.plan))
        ctx.before = recorded(ctx)
        await ctx.venue.stopHub(ctx.led)
        ctx.live = allHubs().filter((i) => i !== ctx.led)
        const tries = await forceViewChange(ctx, ctx.plan)
        const settled = await until(async () => judgeNow(ctx), VIEW_SETTLE_MS, 1000)
        const judged = judgeNow(ctx)
        console.log('VC views after the stop of hub ' + ctx.led + ' (last vote tries ' + tries + ', settled ' + settled.ok + '): ' +
            JSON.stringify({ view: judged.view, baseline: judged.baseline, leaders: judged.leaders, expectedLeader: ctx.plan.expectedLeader,
                byHub: Object.fromEntries(ctx.live.map((h) => [h, judged.byHub[h].fresh])) }))
        assert.ok(judged.ok, 'stopping hub ' + ctx.led + ' (' + (ctx.roots[ctx.led] ? 'previous release' : 'candidate') + '): ' +
            judged.reasons.join('; '))
        ctx.viewChanged = true
    })

    it('live: one more config round commits identically on every live hub after the view change', async function () {
        assert.ok(ctx.live.length === HUB_COUNT - 1, 'the stop did not run')
        await commitRound(ctx, ctx.live, 'post view change')
        const judged = judgeNow(ctx)
        assert.ok(judged.ok, 'after the post-change round: ' + judged.reasons.join('; '))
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
        assert.ok(ctx.viewChanged, 'the view change did not pass')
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
        live: [], rounds: 0, recorders: {}, viewChanged: false, committed: null }

    after(async function () {
        if (ctx.venue) await ctx.venue.stop()
    })

    registerBaseline(ctx)
    registerViewChange(ctx)
    registerCatchUp(ctx)
})
