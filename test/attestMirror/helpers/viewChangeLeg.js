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
 * The pure half of the mixed-fleet view-change leg: recording a hub's PBFT
 * view lines, planning which hubs to freeze so the engine itself completes a
 * view change, driving a hub into a round that times out, judging the outcome
 * against a snapshot taken before the leader stopped, and driving one config
 * round through whichever hub is the rotation leader. Nothing here spawns a
 * process; the venue calls and the clock are passed in, so the unit tier drives
 * every branch.
 *
 * WHY A FREEZE SCHEDULE. In the hub's config PBFT only a proposer whose own
 * round timed out casts a VIEW_CHANGE vote, and a vote is tallied per view
 * across sequences under the stake-weighted rule (more than two thirds). So
 * stopping the leader alone changes nothing: the next hub leads its own slot.
 * A view change completes only when hubs holding more than two thirds of the
 * stake each time out a round of their own, which needs the rounds to stall
 * while those hubs stay reachable. Freezing one live hub at a time does that:
 * each round is short of quorum, every voter is up when it votes, and the hub
 * that completes the tally is the rotation successor of the last voter.
 ********************************************************************/

const NOT_LEADER = /Not the leader for seq/
const STALLED = /Consensus timeout for seq (\d+)/

// The hub log lines that carry a view number. An initiator names the view its
// own timeout moved it to; the new leader names its win; every other hub that
// adopts the announcement names the announcer.
const INITIATED = /PBFT: Initiating view change to view (\d+) \(seq (\d+)\)/
const LEADER_WON = /PBFT: View change to view (\d+); this node is the new leader/
const ANNOUNCED = /PBFT: New view (\d+) announced by (\S+)/
const IGNORED = /PBFT: Ignoring NEW_VIEW for view (\d+) from non-leader (\S+)/

/** The view event one log line carries, or null. */
function parseViewLine (line) {
    let m = INITIATED.exec(line)
    if (m) return { kind: 'initiated', view: Number(m[1]), seq: Number(m[2]), from: null }
    m = LEADER_WON.exec(line)
    if (m) return { kind: 'leader', view: Number(m[1]), seq: null, from: null }
    m = ANNOUNCED.exec(line)
    if (m) return { kind: 'announced', view: Number(m[1]), seq: null, from: m[2] }
    m = IGNORED.exec(line)
    if (m) return { kind: 'ignored', view: Number(m[1]), seq: null, from: m[2] }
    return null
}

/** The view events a block of log text holds, in order. */
function parseViewEvents (text) {
    const events = []
    for (const line of String(text || '').split('\n')) {
        const event = parseViewLine(line)
        if (event) events.push(event)
    }
    return events
}

/**
 * An unbounded record of one hub's view events. The venue keeps only a bounded
 * log tail, so a view line logged before a burst of other output would be gone
 * by the time the leg reads it; the recorder sees every chunk instead and keeps
 * only the view lines. A chunk may end mid-line, so the remainder waits for the
 * next chunk.
 */
function createViewRecorder () {
    let rest = ''
    const recorder = {
        events: [],
        feed (chunk) {
            const lines = (rest + String(chunk)).split('\n')
            rest = lines.pop()
            for (const line of lines) {
                const event = parseViewLine(line)
                if (event) recorder.events.push(event)
            }
        },
        snapshot () { return recorder.events.slice() },
    }
    return recorder
}

/** Feed both output streams of a hub process into a recorder. */
function attachViewRecorder (proc, recorder) {
    if (!proc) throw new Error('viewChangeLeg: no hub process to record')
    for (const stream of [proc.stdout, proc.stderr]) {
        if (stream) stream.on('data', (chunk) => recorder.feed(chunk))
    }
    return recorder
}

/** The highest view any event in the list names, 0 when there is none. */
function maxView (events) {
    let view = 0
    for (const e of events || []) {
        if (e.kind !== 'ignored' && e.view > view) view = e.view
    }
    return view
}

function stakeOf (weights, key) {
    const w = Number(weights[key])
    return Number.isFinite(w) && w >= 0 ? w : NaN
}

// Strictly more than two thirds, the engine's own bar, in the same integer-free form.
const overTwoThirds = (part, total) => 3 * part > 2 * total

function roundRoles (order, stopped) {
    const n = order.length
    const at = order.indexOf(stopped)
    const pick = (k) => order[(at + k) % n]
    const last = pick(2)
    const leader = pick(3)
    const frozenLast = pick(1)
    const live = order.filter((h) => h !== stopped)
    return {
        order,
        stopped,
        first: { frozen: last, proposers: live.filter((h) => h !== last) },
        last: { frozen: frozenLast, proposer: last },
        expectedLeader: leader,
        voters: live,
    }
}

function stakeProblems (plan, stakeByHub, total) {
    const problems = []
    const sum = (hubs) => hubs.reduce((acc, h) => acc + stakeByHub[h], 0)
    if (!overTwoThirds(sum(plan.voters), total)) {
        problems.push('the live hubs hold ' + sum(plan.voters) + ' of ' + total + ' stake, not more than two thirds, ' +
            'so their VIEW_CHANGE votes can never reach quorum')
    }
    const firstUp = plan.voters.filter((h) => h !== plan.first.frozen)
    const lastUp = plan.voters.filter((h) => h !== plan.last.frozen)
    for (const [label, up] of [['first', firstUp], ['last', lastUp]]) {
        if (overTwoThirds(sum(up), total)) {
            problems.push('during the ' + label + ' freeze hubs ' + up.join(',') + ' still hold ' + sum(up) + ' of ' + total +
                ' stake, so the round would commit instead of timing out')
        }
    }
    return problems
}

/**
 * Plan the freeze schedule from the seated set and the hub that was stopped.
 *
 * The election order is the seated keys sorted lowercase, the order the hub's
 * leaderAt uses. With the stopped hub at position r, the hub at r+2 votes last,
 * so the tally completes on the hub at r+3, which logs the win and broadcasts
 * NEW_VIEW; the hub at r+1 is frozen while r+2 votes so that round stalls; and
 * r+2 itself is frozen while every other live hub votes first.
 *
 * @param {object} args
 * @param {string[]} args.seatedKeys   every key in the federation snapshot
 * @param {object} args.weights        `{pubkey: stake}` for the seated keys
 * @param {string[]} args.hubKeys      hub index to the key that hub signs with
 * @param {number} args.stopped        the hub index that was stopped
 * @returns {{order: number[], stopped: number, first: object, last: object, expectedLeader: number, voters: number[]}}
 */
function planViewChange (args) {
    const lower = (k) => String(k).toLowerCase()
    const seated = (args.seatedKeys || []).map(lower).sort()
    const hubKeys = (args.hubKeys || []).map(lower)
    const weights = {}
    for (const key of Object.keys(args.weights || {})) weights[lower(key)] = args.weights[key]
    const problems = []
    if (hubKeys.length < 4) problems.push('a view change needs at least 4 hubs, got ' + hubKeys.length)
    const strays = seated.filter((k) => !hubKeys.includes(k))
    if (strays.length) problems.push(strays.length + ' seated key(s) run no hub, so the rotation can elect a leader that never answers')
    const unseated = hubKeys.map((k, i) => (seated.includes(k) ? null : i)).filter((i) => i !== null)
    if (unseated.length) problems.push('hub(s) ' + unseated.join(',') + ' sign with a key the seated set does not hold')
    if (!hubKeys[args.stopped]) problems.push('the stopped hub ' + args.stopped + ' is not in the fleet')
    if (problems.length) throw new Error('view-change plan: ' + problems.join('; '))
    const order = seated.map((k) => hubKeys.indexOf(k))
    const stakeByHub = {}
    for (const h of order) stakeByHub[h] = stakeOf(weights, hubKeys[h])
    const bad = order.filter((h) => Number.isNaN(stakeByHub[h]))
    if (bad.length) throw new Error('view-change plan: no usable stake for hub(s) ' + bad.join(','))
    const total = order.reduce((acc, h) => acc + stakeByHub[h], 0)
    const plan = roundRoles(order, args.stopped)
    const stake = stakeProblems(plan, stakeByHub, total)
    if (stake.length) throw new Error('view-change plan: ' + stake.join('; '))
    return plan
}

/**
 * Drive one hub into a round of its own that times out. Every refusal as a
 * non-leader consumes one rotation slot on that hub, so asking the same hub
 * again reaches its own slot within one pass of the federation. The answer the
 * leg wants is the engine's timeout, which names the stalled sequence; a commit
 * means the freeze did not hold the quorum off and fails at once.
 *
 * @param {object} args
 * @param {number} args.hub
 * @param {function} args.send          `(hubIndex) => Promise<{status, error}>`
 * @param {number} args.maxAttempts
 * @returns {Promise<{hub: number, seq: number, attempts: number}>}
 */
async function driveStalledRound (args) {
    let attempts = 0
    while (attempts < args.maxAttempts) {
        attempts++
        const result = await args.send(args.hub)
        if (result && String(result.status) === 'success') {
            throw new Error('hub ' + args.hub + ' committed a round that had to stall: the frozen hub did not hold the quorum off')
        }
        const error = String((result && result.error) || 'no answer')
        const stalled = STALLED.exec(error)
        if (stalled) return { hub: args.hub, seq: Number(stalled[1]), attempts }
        if (!NOT_LEADER.test(error)) throw new Error('hub ' + args.hub + ' answered the stalled round with: ' + error)
    }
    throw new Error('hub ' + args.hub + ' never reached a slot of its own in ' + attempts + ' attempts')
}

function hubOutcome (before, after) {
    const fresh = after.slice(before.length)
    return {
        fresh,
        view: maxView(fresh),
        leader: fresh.filter((e) => e.kind === 'leader').map((e) => e.view),
        ignored: fresh.filter((e) => e.kind === 'ignored').length,
        stalledSeqs: fresh.filter((e) => e.kind === 'initiated').map((e) => e.seq),
    }
}

/**
 * Judge a view change from the recorded events. `before` is the snapshot taken
 * before the leader stopped; only events recorded after it count, and the view
 * they reach must be above the highest view any hub had logged by then, so a
 * view line from fleet start or an earlier round can never satisfy the check.
 *
 * Passing needs: a live hub logged winning a view above that baseline (the
 * engine tallied a VIEW_CHANGE quorum and broadcast NEW_VIEW); every live hub
 * reached exactly that view; and no live hub ignored a NEW_VIEW.
 *
 * @param {object} args
 * @param {object} args.before   `{hub: events[]}` snapshot at the stop
 * @param {object} args.after    `{hub: events[]}` the recorders now
 * @param {number[]} args.live   the hubs that must agree
 * @returns {{ok: boolean, view: number, baseline: number, leaders: number[], byHub: object, reasons: string[]}}
 */
function judgeViewChange (args) {
    const baseline = Math.max(0, ...Object.values(args.before).map(maxView))
    const byHub = {}
    for (const h of args.live) byHub[h] = hubOutcome(args.before[h] || [], args.after[h] || [])
    const leaders = args.live.filter((h) => byHub[h].leader.some((v) => v > baseline))
    const view = leaders.length ? Math.max(...leaders.map((h) => Math.max(...byHub[h].leader))) : 0
    const reasons = []
    if (!leaders.length) {
        reasons.push('no live hub logged winning a view above ' + baseline + ' after the stop: the engine completed no ' +
            'VIEW_CHANGE quorum, so this run proves nothing about the certified-view and view-reset gates')
    }
    for (const h of args.live) {
        const o = byHub[h]
        if (view && o.view !== view) reasons.push('hub ' + h + ' reached view ' + o.view + ', not the agreed view ' + view)
        if (o.ignored) reasons.push('hub ' + h + ' ignored ' + o.ignored + ' NEW_VIEW announcement(s): a stuck view change')
    }
    return { ok: reasons.length === 0, view, baseline, leaders, byHub, reasons }
}

/** The hubs that logged an ignored NEW_VIEW after their snapshot. */
function ignoredSince (before, after, hubs) {
    return hubs.filter((h) => hubOutcome(before[h] || [], after[h] || []).ignored > 0)
}

/**
 * The config one round carries, and where each hub holds it afterwards. The key
 * is a plain consensus parameter, never a node-local one (hosts, ports and
 * credentials are refused by every leader).
 *
 * @param {string} coin    the coin spelling the venue's hubs store
 * @param {string} network
 * @param {string} marker  a value unique to this round
 */
function roundConfig (coin, network, marker) {
    const value = String(marker)
    return {
        config: { [coin]: { [network]: { node: { GAS_PRICE: value } } } },
        read: { module: 'node', param: 'GAS_PRICE', value },
    }
}

/**
 * Offer one config round to the live hubs in rotation order until a hub accepts
 * it. Every refusal as a non-leader consumes one rotation slot on that hub, so a
 * full pass over the live hubs always reaches the leader of some slot; the pass
 * count is bounded so a federation with no leader fails instead of spinning.
 *
 * A hub's slots drift apart once rounds have stalled, so a caller that has
 * driven stalls passes one pass per federation member: each hub then tries that
 * many consecutive slots and reaches its own.
 *
 * A build that elects its proposal slot at its current view but stamps view 0
 * leads a round every follower rejects once a view change has happened; that
 * round times out. `stallOk(hub)` names the hubs whose timeout is recorded and
 * walked past rather than failed, and the stall is returned as evidence.
 *
 * @param {object} args
 * @param {number[]} args.live         live hub indexes
 * @param {function} args.send         `(hubIndex) => Promise<{status, error}>`
 * @param {number} [args.passes]       passes over the live hubs, default 2
 * @param {function} [args.stallOk]    `(hubIndex) => boolean`, default none
 * @returns {Promise<{hub: number, attempts: number, stalls: Array<{hub: number, seq: number}>}>}
 */
async function submitRound (args) {
    const passes = args.passes || 2
    const stallOk = args.stallOk || (() => false)
    const refused = []
    const stalls = []
    let attempts = 0
    for (let p = 0; p < passes; p++) {
        for (const hub of args.live) {
            attempts++
            const result = await args.send(hub)
            if (result && String(result.status) === 'success') return { hub, attempts, stalls }
            const error = String((result && result.error) || 'no answer')
            const stalled = STALLED.exec(error)
            if (stalled && stallOk(hub)) { stalls.push({ hub, seq: Number(stalled[1]) }); continue }
            if (!NOT_LEADER.test(error)) throw new Error('hub ' + hub + ' refused the config round: ' + error)
            refused.push(hub)
        }
    }
    throw new Error('no live hub accepted the config round in ' + attempts + ' attempts (refused by ' + refused.join(',') + ')')
}

/**
 * Poll until every hub in `hubs` holds the value, or the bound elapses.
 *
 * @param {object} args
 * @param {number[]} args.hubs
 * @param {function} args.read       `(hubIndex) => Promise<string|undefined>`
 * @param {string} args.value
 * @param {number} args.timeoutMs
 * @param {number} [args.intervalMs]
 * @param {function} [args.now]      clock, default Date.now
 * @param {function} [args.sleep]    `(ms) => Promise`
 * @returns {Promise<{values: object}>}
 */
async function waitHeldEverywhere (args) {
    const now = args.now || Date.now
    const sleep = args.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    const interval = args.intervalMs || 1000
    const deadline = now() + args.timeoutMs
    let values = {}
    for (;;) {
        values = {}
        for (const hub of args.hubs) values[hub] = await args.read(hub)
        const lagging = args.hubs.filter((h) => values[h] !== args.value)
        if (lagging.length === 0) return { values }
        if (now() >= deadline) {
            throw new Error('hub(s) ' + lagging.join(', ') + ' did not hold ' + JSON.stringify(args.value) + ' within ' +
                args.timeoutMs + ' ms; saw ' + JSON.stringify(values))
        }
        await sleep(interval)
    }
}

/**
 * The hubs that run the previous release: every second hub starting at 1, so a
 * five hub fleet is candidate, previous, candidate, previous, candidate and a
 * stopped leader can be either build.
 *
 * @param {number} hubCount
 * @param {string} prevRoot
 * @returns {object} `{index: root}` for the venue's hubRepoRoots
 */
function previousReleaseRoots (hubCount, prevRoot) {
    if (!Number.isInteger(hubCount) || hubCount < 4) throw new Error('a view change needs at least 4 hubs, got ' + hubCount)
    const roots = {}
    for (let i = 1; i < hubCount; i += 2) roots[i] = prevRoot
    return roots
}

module.exports = {
    NOT_LEADER,
    STALLED,
    parseViewLine,
    parseViewEvents,
    createViewRecorder,
    attachViewRecorder,
    maxView,
    planViewChange,
    driveStalledRound,
    judgeViewChange,
    ignoredSince,
    roundConfig,
    submitRound,
    waitHeldEverywhere,
    previousReleaseRoots,
}
