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
const EventEmitter = require('events')
const leg = require('../../attestMirror/helpers/viewChangeLeg')

const INIT = (view, seq) => 'x PBFT: Initiating view change to view ' + view + ' (seq ' + seq + ')\n'
const WON = (view) => 'x PBFT: View change to view ' + view + '; this node is the new leader\n'
const ANNOUNCED = (view) => 'x PBFT: New view ' + view + ' announced by 127.0.0.1:9\n'
const IGNORED = (view) => 'x PBFT: Ignoring NEW_VIEW for view ' + view + ' from non-leader 127.0.0.1:8\n'

// Five equal stakes; hub index order differs from election (sorted key) order.
const KEYS = ['01', '02', '03', '04', '05'].map((b) => b.repeat(32))
const HUB_KEYS = [KEYS[3], KEYS[0], KEYS[4], KEYS[2], KEYS[1]]
const EQUAL = Object.fromEntries(KEYS.map((k) => [k, '1000']))

describe('viewChangeLeg: reading and recording view lines', function () {
    it('parses the initiated, leader, announced and ignored lines in order and skips the rest', function () {
        const events = leg.parseViewEvents('noise\n' + INIT(1, 7) + ANNOUNCED(1) + IGNORED(1) + WON(1) + 'PBFT: other\n')
        assert.deepStrictEqual(events.map((e) => e.kind), ['initiated', 'announced', 'ignored', 'leader'])
        assert.deepStrictEqual(events[0], { kind: 'initiated', view: 1, seq: 7, from: null })
        assert.strictEqual(events[1].from, '127.0.0.1:9')
        assert.deepStrictEqual(leg.parseViewEvents(undefined), [])
    })

    it('records a line split across chunks once it completes, and snapshots by copy', function () {
        const r = leg.createViewRecorder()
        const line = WON(2)
        r.feed(line.slice(0, 10))
        assert.deepStrictEqual(r.events, [])
        r.feed(line.slice(10) + 'other\n' + INIT(2, 3).slice(0, 5))
        const snap = r.snapshot()
        r.feed(INIT(2, 3).slice(5))
        assert.deepStrictEqual(snap.map((e) => e.kind), ['leader'])
        assert.deepStrictEqual(r.events.map((e) => e.kind), ['leader', 'initiated'])
    })

    it('records both output streams of a process and refuses a missing one', function () {
        const proc = { stdout: new EventEmitter(), stderr: new EventEmitter() }
        const r = leg.attachViewRecorder(proc, leg.createViewRecorder())
        proc.stdout.emit('data', Buffer.from(INIT(1, 4)))
        proc.stderr.emit('data', Buffer.from(IGNORED(1)))
        assert.deepStrictEqual(r.events.map((e) => e.kind), ['initiated', 'ignored'])
        assert.throws(() => leg.attachViewRecorder(null, leg.createViewRecorder()), /no hub process to record/)
    })

    it('takes the highest view from every kind but an ignored line', function () {
        assert.strictEqual(leg.maxView(leg.parseViewEvents(INIT(1, 2) + IGNORED(4))), 1)
        assert.strictEqual(leg.maxView([]), 0)
    })
})

describe('viewChangeLeg: planning the freeze schedule', function () {
    it('orders hubs by sorted key and puts the last voter two past the stopped hub', function () {
        const plan = leg.planViewChange({ seatedKeys: KEYS, weights: EQUAL, hubKeys: HUB_KEYS, stopped: 4 })
        assert.deepStrictEqual(plan.order, [1, 4, 3, 0, 2])
        assert.deepStrictEqual(plan.first, { frozen: 0, proposers: [1, 3, 2] })
        assert.deepStrictEqual(plan.last, { frozen: 3, proposer: 0 })
        assert.strictEqual(plan.expectedLeader, 2)
        assert.deepStrictEqual(plan.voters, [1, 3, 0, 2])
    })

    it('wraps the ring and reads keys case-insensitively', function () {
        const upper = HUB_KEYS.map((k) => k.toUpperCase())
        const plan = leg.planViewChange({ seatedKeys: KEYS, weights: EQUAL, hubKeys: upper, stopped: 0 })
        assert.deepStrictEqual(plan.last, { frozen: 2, proposer: 1 })
        assert.strictEqual(plan.expectedLeader, 4)
    })

    it('refuses a seated key with no hub, a hub key the set lacks, and a fleet below four', function () {
        const stray = KEYS.concat(['06'.repeat(32)])
        assert.throws(() => leg.planViewChange({ seatedKeys: stray, weights: EQUAL, hubKeys: HUB_KEYS, stopped: 0 }),
            /1 seated key\(s\) run no hub/)
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS.slice(1), weights: EQUAL, hubKeys: HUB_KEYS, stopped: 0 }),
            /hub\(s\) 1 sign with a key the seated set does not hold/)
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS.slice(0, 3), weights: EQUAL, hubKeys: KEYS.slice(0, 3), stopped: 0 }),
            /at least 4 hubs, got 3/)
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS, weights: EQUAL, hubKeys: HUB_KEYS, stopped: 9 }),
            /stopped hub 9 is not in the fleet/)
    })

    it('refuses stake that cannot vote a view change or would let a frozen round commit', function () {
        const whale = Object.assign({}, EQUAL, { [HUB_KEYS[4]]: '9000' })
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS, weights: whale, hubKeys: HUB_KEYS, stopped: 4 }),
            /live hubs hold 4000 of 13000 stake, not more than two thirds/)
        const heavy = Object.assign({}, EQUAL, { [HUB_KEYS[2]]: '9000' })
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS, weights: heavy, hubKeys: HUB_KEYS, stopped: 4 }),
            /during the last freeze hubs 1,0,2 still hold 11000 of 13000 stake/)
        const missing = Object.assign({}, EQUAL, { [HUB_KEYS[1]]: undefined })
        assert.throws(() => leg.planViewChange({ seatedKeys: KEYS, weights: missing, hubKeys: HUB_KEYS, stopped: 4 }),
            /no usable stake for hub\(s\) 1/)
    })
})

describe('viewChangeLeg: driving a hub into a stalled round', function () {
    const refuse = { status: 'error', error: 'Not the leader for seq 9 (leader: a)' }
    const stall = { error: 'Consensus timeout for seq 12 (received 3 prepares, 0 commits, need 4)' }

    it('asks the same hub until its own slot times out and returns that seq', async function () {
        const asked = []
        const got = await leg.driveStalledRound({ hub: 2, maxAttempts: 5, send: async (i) => { asked.push(i); return asked.length < 3 ? refuse : stall } })
        assert.deepStrictEqual(got, { hub: 2, seq: 12, attempts: 3 })
        assert.deepStrictEqual(asked, [2, 2, 2])
    })

    it('fails at once when the round commits, because the freeze did not hold the quorum off', async function () {
        await assert.rejects(leg.driveStalledRound({ hub: 1, maxAttempts: 5, send: async () => ({ status: 'success' }) }),
            /hub 1 committed a round that had to stall/)
    })

    it('fails on any other answer, an empty one included, and is bounded', async function () {
        await assert.rejects(leg.driveStalledRound({ hub: 1, maxAttempts: 5, send: async () => ({ error: 'Config key "x" is not allowed' }) }),
            /hub 1 answered the stalled round with: Config key/)
        await assert.rejects(leg.driveStalledRound({ hub: 1, maxAttempts: 5, send: async () => null }), /with: no answer/)
        let calls = 0
        await assert.rejects(leg.driveStalledRound({ hub: 3, maxAttempts: 4, send: async () => { calls++; return refuse } }),
            /hub 3 never reached a slot of its own in 4 attempts/)
        assert.strictEqual(calls, 4)
    })
})

function rec (text) { return leg.parseViewEvents(text) }

describe('viewChangeLeg: judging a view change against the pre-stop snapshot', function () {
    it('passes when a hub won a view above the baseline and every live hub reached it', function () {
        const before = { 0: [], 1: [], 2: [] }
        const after = { 0: rec(INIT(1, 3) + ANNOUNCED(1)), 1: rec(INIT(1, 5)), 2: rec(INIT(1, 4) + WON(1)) }
        const judged = leg.judgeViewChange({ before, after, live: [0, 1, 2] })
        assert.strictEqual(judged.ok, true, judged.reasons.join('; '))
        assert.deepStrictEqual([judged.view, judged.baseline, judged.leaders], [1, 0, [2]])
    })

    it('fails when the only win was logged before the stop, however the tails read', function () {
        const old = rec(WON(1))
        const judged = leg.judgeViewChange({ before: { 0: old, 1: [] }, after: { 0: old, 1: [] }, live: [0, 1] })
        assert.strictEqual(judged.ok, false)
        assert.ok(/no live hub logged winning a view above 1 after the stop/.test(judged.reasons[0]), judged.reasons[0])
    })

    it('does not count a new win that only repeats the baseline view', function () {
        const old = rec(INIT(1, 2))
        const judged = leg.judgeViewChange({ before: { 0: old }, after: { 0: old.concat(rec(WON(1))) }, live: [0] })
        assert.strictEqual(judged.ok, false)
        assert.deepStrictEqual(judged.leaders, [])
    })

    it('fails a live hub that never reached the agreed view, and a stuck NEW_VIEW', function () {
        const after = { 0: rec(INIT(1, 3) + WON(1)), 1: rec('quiet\n'), 2: rec(INIT(1, 4) + IGNORED(1)) }
        const judged = leg.judgeViewChange({ before: {}, after, live: [0, 1, 2] })
        assert.strictEqual(judged.ok, false)
        assert.ok(/hub 1 reached view 0, not the agreed view 1/.test(judged.reasons.join(';')))
        assert.ok(/hub 2 ignored 1 NEW_VIEW/.test(judged.reasons.join(';')))
        assert.deepStrictEqual(leg.ignoredSince({}, after, [0, 1, 2]), [2])
        assert.deepStrictEqual(leg.ignoredSince({ 2: after[2] }, after, [0, 1, 2]), [])
    })
})

describe('viewChangeLeg: offering a round to the rotation leader', function () {
    const refuse = { status: 'error', error: 'Not the leader for seq 9 (leader: a)' }
    const stall = { error: 'Consensus timeout for seq 6 (received 1 prepares, 0 commits, need 4)' }

    it('walks the live hubs until one accepts and reports how many attempts it took', async function () {
        const asked = []
        const got = await leg.submitRound({ live: [0, 2, 3], send: async (i) => { asked.push(i); return i === 3 ? { status: 'success' } : refuse } })
        assert.deepStrictEqual(got, { hub: 3, attempts: 3, stalls: [] })
        assert.deepStrictEqual(asked, [0, 2, 3])
    })

    it('makes further passes because each refusal moves the rotation one slot', async function () {
        let calls = 0
        const got = await leg.submitRound({ live: [0, 1], send: async () => (++calls === 3 ? { status: 'success' } : refuse) })
        assert.deepStrictEqual(got, { hub: 0, attempts: 3, stalls: [] })
    })

    it('records and walks past a stall only from a hub the caller names', async function () {
        const got = await leg.submitRound({ live: [1, 2], stallOk: (i) => i === 1, send: async (i) => (i === 1 ? stall : { status: 'success' }) })
        assert.deepStrictEqual(got, { hub: 2, attempts: 2, stalls: [{ hub: 1, seq: 6 }] })
        await assert.rejects(leg.submitRound({ live: [2, 1], stallOk: (i) => i === 1, send: async () => stall }),
            /hub 2 refused the config round: Consensus timeout for seq 6/)
    })

    it('throws on any other refusal, an empty answer included, and is bounded', async function () {
        await assert.rejects(leg.submitRound({ live: [0, 1], send: async () => ({ status: 'error', error: 'Consensus timeout for seq 4' }) }),
            /hub 0 refused the config round: Consensus timeout/)
        await assert.rejects(leg.submitRound({ live: [4], send: async () => null }), /refused the config round: no answer/)
        let calls = 0
        await assert.rejects(leg.submitRound({ live: [0, 1], passes: 3, send: async () => { calls++; return refuse } }),
            /no live hub accepted the config round in 6 attempts/)
        assert.strictEqual(calls, 6)
    })
})

describe('viewChangeLeg: waiting for a value on every hub', function () {
    function clock () {
        const c = { t: 0 }
        c.now = () => c.t
        c.sleep = async (ms) => { c.t += ms }
        return c
    }

    it('returns once every hub holds the value', async function () {
        const c = clock()
        const seen = { 0: ['a', 'v'], 1: ['v', 'v'] }
        const got = await leg.waitHeldEverywhere({
            hubs: [0, 1], value: 'v', timeoutMs: 10000, intervalMs: 1000, now: c.now, sleep: c.sleep,
            read: async (i) => seen[i].length > 1 ? seen[i].shift() : seen[i][0],
        })
        assert.deepStrictEqual(got.values, { 0: 'v', 1: 'v' })
    })

    it('fails after the bound naming the lagging hub and what every hub held', async function () {
        const c = clock()
        await assert.rejects(leg.waitHeldEverywhere({
            hubs: [0, 2], value: 'v', timeoutMs: 3000, intervalMs: 1000, now: c.now, sleep: c.sleep,
            read: async (i) => (i === 0 ? 'v' : 'old'),
        }), /hub\(s\) 2 did not hold "v" within 3000 ms; saw \{"0":"v","2":"old"\}/)
        assert.ok(c.t <= 3000)
    })

    it('builds one config round with a unique value under a non-node-local key', function () {
        const round = leg.roundConfig('BTC', 'regtest', 700001)
        assert.deepStrictEqual(round.config, { BTC: { regtest: { node: { GAS_PRICE: '700001' } } } })
        assert.deepStrictEqual(round.read, { module: 'node', param: 'GAS_PRICE', value: '700001' })
    })
})

describe('viewChangeLeg: which hubs run the previous release', function () {
    it('puts every second hub from 1 on the previous root', function () {
        assert.deepStrictEqual(leg.previousReleaseRoots(5, '/prev'), { 1: '/prev', 3: '/prev' })
        assert.deepStrictEqual(leg.previousReleaseRoots(4, '/prev'), { 1: '/prev', 3: '/prev' })
    })

    it('refuses a fleet too small to change view', function () {
        assert.throws(() => leg.previousReleaseRoots(3, '/prev'), /at least 4 hubs, got 3/)
        assert.throws(() => leg.previousReleaseRoots(undefined, '/prev'), /at least 4 hubs/)
    })
})
