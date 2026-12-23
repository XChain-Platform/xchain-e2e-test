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
 * A row-root archive too large to announce, and the upgrade that settles it.
 *
 * Release v1.0.10 announces a finalized archive with one identifier per row. Past
 * the peers' payload limit that frame ends every socket of the hub that sent it,
 * and the bundle announcement queued behind it is lost as well. The archive is on
 * DOGE, its author records it as anchored, and every follower keeps it as signed.
 *
 * Five hubs run that release here with a 64 KiB limit, and 500 price rows make the
 * announcement larger than that. The drill proves the failure, upgrades the hubs
 * one at a time with the author first, and then proves that every hub settled the
 * stuck batch and that a new oversize batch anchors and settles everywhere.
 *
 * README.md, "Row-root rolling upgrade", says how to run it and what each case proves.
 ********************************************************************/

const assert = require('assert')
const path = require('path')

const { until, mineDogeBlocks } = require('../helpers/mirrorDrillWaits')
const { LEG_FLOOR_MS } = require('../helpers/barrierFamilyDrive')
const {
    HUB_COUNT, PAYLOAD_LIMIT, PRICE_ROWS, ANNOUNCE_RETRY_MS, hubSource, resolveTrees
} = require('../helpers/row_root_roll/config')
const { buildPriceRows } = require('../helpers/row_root_roll/price_rows')
const { measureFrames, frameProblem } = require('../helpers/row_root_roll/frame_probe')
const { peersThatRefusedUs, oversizeSends, payloadErrors } = require('../helpers/row_root_roll/socket_log')
const {
    upgradeOrder, formsQuorum, hubsToFlush, repeatedSequences, batchFaults
} = require('../helpers/row_root_roll/verdicts')
const reads = require('../helpers/row_root_roll/reads')
const fleet = require('../helpers/row_root_roll/fleet')
const { bootFleet, stopFleet } = require('../helpers/row_root_roll/boot')

const BUILD_ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const ROUND_TRIES = 10
const SETTLE_MS = 5 * 60 * 1000
const OBSERVE_MS = 3 * ANNOUNCE_RETRY_MS

/** The fields every hub must agree on. The DOGE block is left out: an author does not record it. */
function sharedFields (batch) {
    const out = {}
    for (const name of ['row_root', 'author', 'batch_seq', 'row_count', 'match_count', 'anchor_txid',
        'body_sha', 'leaves_sha']) out[name] = batch[name]
    return Object.assign(out, { status: 'anchored' })
}

/** Poll for as long as `ms` and fail the moment `violation` names one. */
async function staysTrue (violation, ms) {
    const broken = await until(async () => {
        const found = await violation()
        return { ok: Boolean(found), found }
    }, ms, 2000)
    assert.ok(!broken.ok, broken.found)
}

async function waitSettled (ctx, batch, hubs, label) {
    const expected = sharedFields(batch)
    let faults = []
    const seen = await until(async () => {
        faults = batchFaults(await reads.readBatchEverywhere(ctx, batch.row_root, hubs), expected)
        if (faults.length) await mineDogeBlocks(1)
        return { ok: faults.length === 0 }
    }, SETTLE_MS, 5000)
    assert.ok(seen.ok, label + ': batch ' + batch.batch_seq + ' did not settle: ' + faults.join('; '))
}

/** Drive checkpoints and flushes until a new root batch anchors, and return it as its author holds it. */
async function anchorRootBatch (ctx, afterSeq, label) {
    for (let t = 1; t <= ROUND_TRIES; t++) {
        await fleet.finalizeCheckpoint(ctx, label)
        const flushed = await fleet.flush(ctx, fleet.allHubs(ctx))
        const [batch] = await fleet.anchoredAbove(ctx, afterSeq)
        if (batch) {
            const author = ctx.venue.hubs.find((h) => h.pubkey.toLowerCase() === String(batch.author).toLowerCase())
            assert.ok(author, 'batch ' + batch.batch_seq + ' names an author this fleet does not run')
            console.log('RR ' + label + ': hub ' + author.index + ' anchored root batch ' + batch.batch_seq +
                ' (' + batch.row_count + ' rows) in ' + batch.anchor_txid)
            return Object.assign({ hub: author.index }, await reads.readBatch(ctx, author.index, batch.row_root))
        }
        console.log('RR ' + label + ' try ' + t + ': ' + (flushed ? 'hub ' + flushed.hub + ' anchored no root batch' : 'no hub anchored'))
        await fleet.bury()
    }
    assert.fail(label + ': no root batch anchored in ' + ROUND_TRIES + ' tries\n' + ctx.venue.logTail('hub0').slice(-3000))
}

/** No sequence has two anchors on DOGE, and the stuck one still has only its first. */
async function assertSingleAnchors (ctx, label) {
    const anchors = await reads.readAnchors(ctx)
    assert.deepStrictEqual(repeatedSequences(anchors), [], label + ': a batch sequence was anchored twice')
    const stuck = anchors.filter((a) => a.seq === Number(ctx.stuck.batch_seq)).map((a) => a.txid)
    assert.deepStrictEqual([...new Set(stuck)], [String(ctx.stuck.anchor_txid)], label + ': the stuck sequence changed its anchor')
}

/** Nothing an upgraded hub sent since its upgrade crossed the limit of any peer. */
function assertNoOversizeFrom (ctx, hubs, label) {
    for (const i of hubs) {
        const sent = oversizeSends(ctx.recorders[i].since(ctx.upgradedAt[i]))
        assert.deepStrictEqual(sent, [], label + ': upgraded hub ' + i + ' sent an oversize frame')
    }
}

function registerPreconditions (ctx) {
    it('precondition: 500 rows overflow only the v1.0.10 FINALIZED, measured with each release\'s own code', function () {
        Object.assign(ctx, resolveTrees(process.env, BUILD_ROOT))
        const rows = buildPriceRows({ stage: 1, rows: PRICE_ROWS, referenceBlock: 1000, blockTime: 1700000000 })
        const before = measureFrames({ hubRoot: hubSource(ctx.oldRoot), rows })
        const after = measureFrames({ hubRoot: hubSource(ctx.newRoot), rows })
        console.log('RR frames, limit ' + PAYLOAD_LIMIT + ': old ' + JSON.stringify(before) + ', new ' + JSON.stringify(after))
        assert.strictEqual(frameProblem(before, PAYLOAD_LIMIT), null, 'FAILED DRIVE (not a skip): the old release would not fail')
        assert.ok(after.signRequestBytes < PAYLOAD_LIMIT && after.finalizedBytes < PAYLOAD_LIMIT,
            'the new release still builds a root frame past the limit')
        ctx.measured = true
    })

    it('live: five hubs on the old release finalize checkpoints with this fleet holding a signing quorum', async function () {
        assert.ok(ctx.measured, 'the frame precondition did not pass')
        await bootFleet(ctx)
        await fleet.finalizeCheckpoint(ctx, 'baseline')
        ctx.weights = await reads.readSigningWeights(ctx)
        assert.ok(formsQuorum(ctx.weights, fleet.allHubs(ctx)),
            'FAILED DRIVE (not a skip): the signing set holds stake this fleet does not run, so no archive can reach quorum')
        await fleet.seedPrices(ctx, 1)
        ctx.booted = true
    })
}

function registerFailure (ctx) {
    it('live: the first root anchor is valid on DOGE, and its announcement costs the author every peer socket', async function () {
        assert.ok(ctx.booted, 'the fleet did not boot')
        const marks = fleet.allHubs(ctx).map((i) => ctx.recorders[i].mark())
        const batch = await anchorRootBatch(ctx, -1, 'failure')
        assert.ok(Number(batch.row_count) >= PRICE_ROWS, 'the batch carries ' + batch.row_count + ' rows, fewer than were seeded')
        ctx.stuck = batch
        ctx.followers = fleet.allHubs(ctx).filter((i) => i !== batch.hub)
        await fleet.waitForLedgerAnchor(ctx, batch)

        let refusedBy = []
        let errors = 0
        const seen = await until(async () => {
            refusedBy = peersThatRefusedUs(ctx.recorders[batch.hub].since(marks[batch.hub]))
            errors = ctx.followers.reduce((n, i) => n + payloadErrors(ctx.recorders[i].since(marks[i])), 0)
            return { ok: errors > 0 && ctx.followers.every((i) => refusedBy.includes(ctx.venue.hubs[i].p2pAddr)) }
        }, 60 * 1000, 1000)
        console.log('RR failure: closed 1009 on the author by ' + refusedBy.join(', ') + '; ' + errors + ' payload error(s) on followers')
        assert.ok(seen.ok, 'not every follower dropped the author over an oversize frame')
        for (const i of ctx.followers) {
            assert.deepStrictEqual(oversizeSends(ctx.recorders[i].since(marks[i])), [], 'follower ' + i + ' sent an oversize frame')
        }
    })

    it('live: past DOGE finality and three retry periods every follower still holds the batch as signed, with no bundle stamp', async function () {
        assert.ok(ctx.stuck, 'no root batch anchored')
        const sections = await reads.readAnchoredSections(ctx, ctx.stuck.hub, ctx.stuck.anchor_txid)
        assert.ok(sections.length > 0, 'the author stamped no checkpoint with its own anchor')
        ctx.sections = sections
        await fleet.bury()
        await staysTrue(async () => {
            for (const i of ctx.followers) {
                const row = await reads.readBatch(ctx, i, ctx.stuck.row_root)
                if (!row) return 'follower ' + i + ' never stored the batch'
                if (row.status !== 'signed' || row.anchor_txid) return 'follower ' + i + ' holds the batch as ' + row.status
                const stamps = await reads.readStamps(ctx, i, sections)
                if (stamps.length !== sections.length) return 'follower ' + i + ' lacks a checkpoint of the bundle'
                if (stamps.some((s) => s.anchor_txid)) return 'follower ' + i + ' was told the bundle is done'
            }
            return null
        }, OBSERVE_MS)
        ctx.failed = true
        ctx.order = upgradeOrder(HUB_COUNT, ctx.stuck.hub)
    })
}

/** One hub moves to the new release while the others keep running. */
async function upgradeStep (ctx, step) {
    const i = ctx.order[step]
    const label = 'upgrade ' + (step + 1) + ' of ' + HUB_COUNT + ' (hub ' + i + ')'
    ctx.upgradedAt[i] = await fleet.restartHub(ctx, i, { root: ctx.newRoot })
    ctx.upgraded.push(i)
    await waitSettled(ctx, ctx.stuck, [i], label)
    await fleet.finalizeCheckpoint(ctx, label)

    const plan = hubsToFlush({
        weights: ctx.weights, upgraded: ctx.upgraded, flushOldQuorum: process.env.ROOT_ROLL_FLUSH_OLD_QUORUM === '1'
    })
    if (plan.exposed) {
        console.log('RR ' + label + ': the hubs still on the old release form a quorum alone and can anchor sequence ' +
            ctx.stuck.batch_seq + ' again; publishers triggered: ' + plan.hubs.join(','))
    }
    const flushed = await fleet.flush(ctx, plan.hubs)
    console.log('RR ' + label + ': ' + (flushed ? 'hub ' + flushed.hub + ' anchored' : 'no triggered hub was elected'))
    await fleet.bury()
    await assertSingleAnchors(ctx, label)
    assertNoOversizeFrom(ctx, ctx.upgraded, label)
    ctx.steps = step + 1
}

function registerRoll (ctx) {
    for (let step = 0; step < HUB_COUNT; step++) {
        const who = step === 0 ? 'the author' : 'follower ' + step + ' of ' + (HUB_COUNT - 1)
        it('live: after ' + who + ' upgrades it holds the stuck batch anchored, checkpoints finalize, and nothing anchors twice', async function () {
            assert.ok(ctx.failed, 'the failure was not reproduced')
            assert.strictEqual(ctx.steps, step, 'an earlier upgrade did not pass')
            await upgradeStep(ctx, step)
        })
    }
}

async function assertNextSeqAgrees (ctx, floor, label) {
    let next = {}
    const seen = await until(async () => {
        next = {}
        for (const i of fleet.allHubs(ctx)) next[i] = await reads.readNextSeq(ctx, i)
        const values = new Set(Object.values(next))
        if (values.size > 1) await mineDogeBlocks(1)
        return { ok: values.size === 1 && [...values][0] > floor }
    }, SETTLE_MS, 5000)
    assert.ok(seen.ok, label + ': the hubs disagree on the next batch sequence past ' + floor + ': ' + JSON.stringify(next))
    return next[0]
}

/** Restart a follower that has signed the batch but cannot have settled it: the anchor is not buried yet. */
async function restartMidRound (ctx, batch) {
    const i = fleet.allHubs(ctx).find((hub) => hub !== batch.hub)
    const held = await reads.readBatch(ctx, i, batch.row_root)
    assert.ok(held && held.status === 'signed', 'hub ' + i + ' was to restart between signing and settling, but holds ' +
        (held ? held.status : 'nothing'))
    await fleet.restartHub(ctx, i)
    console.log('RR new round: restarted hub ' + i + ' while it held batch ' + batch.batch_seq + ' as signed')
}

/**
 * Print, without judging, which hubs got the stamp of the lost bundle announcement. Settling
 * the batch does not write it, and a later checkpoint supersedes the unstamped one.
 */
async function reportLostStamps (ctx) {
    const missing = []
    for (const i of ctx.followers) {
        const stamps = await reads.readStamps(ctx, i, ctx.sections)
        if (stamps.some((s) => !s.anchor_txid)) missing.push(i)
    }
    console.log('RR after the roll: hubs without the stuck bundle\'s checkpoint stamp: ' + (missing.join(', ') || 'none'))
}

function registerRecovery (ctx) {
    it('live: all five hubs hold the stuck batch with identical rows and agree on the next batch sequence', async function () {
        assert.strictEqual(ctx.steps, HUB_COUNT, 'the roll did not finish')
        await waitSettled(ctx, ctx.stuck, fleet.allHubs(ctx), 'after the roll')
        const stamps = {}
        for (const i of fleet.allHubs(ctx)) {
            stamps[i] = (await reads.readPriceStamps(ctx, i, 1)).map((s) => s.batch_seq + ':' + s.n + ':' + s.pending).join(',')
        }
        assert.strictEqual(new Set(Object.values(stamps)).size, 1, 'the hubs stamped the price rows differently: ' + JSON.stringify(stamps))
        await reportLostStamps(ctx)
        ctx.nextSeq = await assertNextSeqAgrees(ctx, Number(ctx.stuck.batch_seq), 'after the roll')
    })

    it('live: a new batch the old release could not announce reaches quorum, anchors as a row root, and settles on every hub, one restarted mid-round', async function () {
        assert.ok(ctx.nextSeq, 'the hubs did not agree on the next sequence')
        await fleet.seedPrices(ctx, 2)
        const batch = await anchorRootBatch(ctx, ctx.nextSeq - 1, 'new round')
        await restartMidRound(ctx, batch)
        await fleet.bury()
        await fleet.waitForLedgerAnchor(ctx, batch)
        await waitSettled(ctx, batch, fleet.allHubs(ctx), 'new round')
        for (const i of fleet.allHubs(ctx)) {
            const stamps = await reads.readPriceStamps(ctx, i, 2)
            assert.deepStrictEqual(stamps.map((s) => [Number(s.batch_seq), Number(s.n), Number(s.pending)]),
                [[Number(batch.batch_seq), PRICE_ROWS, 0]], 'hub ' + i + ' did not stamp the new rows with the new batch')
        }
        await assertNextSeqAgrees(ctx, Number(batch.batch_seq), 'new round')
        await fleet.finalizeCheckpoint(ctx, 'after the new round')
        await assertSingleAnchors(ctx, 'new round')
        assertNoOversizeFrom(ctx, fleet.allHubs(ctx), 'new round')
    })
}

describe('row-root rolling upgrade: an oversize FINALIZED strands v1.0.10 followers, and the upgraded fleet settles it', function () {
    this.timeout(4 * LEG_FLOOR_MS)

    const ctx = {
        venue: null, dogeVenue: null, dogeRail: null, btcNode: null, tipFeeder: null, scratch: null, signerDirs: [],
        oldRoot: null, newRoot: null, recorders: {}, ledgerMark: 0, weights: null, measured: false, booted: false,
        stuck: null, sections: [], followers: [], failed: false, order: [], upgraded: [], upgradedAt: {}, steps: 0, nextSeq: null
    }

    after(async function () {
        await stopFleet(ctx)
    })

    registerPreconditions(ctx)
    registerFailure(ctx)
    registerRoll(ctx)
    registerRecovery(ctx)
})
