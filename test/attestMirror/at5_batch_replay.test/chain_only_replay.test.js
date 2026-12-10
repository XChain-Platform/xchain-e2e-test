'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

const assert = require('assert')

const { AttestMirrorVenue, attachedCoinVenueOpts } = require('../../helpers/attestMirrorVenue')
const chainRail = require('../../helpers/chainRail')
const {
    waitForVenueIndexersAtTip, readAppliedResponse, readContractState,
} = require('../helpers/mirrorDrillFixture')
const {
    untilOrClearDogeStall, venueTipProbe, waitForAppliedEverywhere, widenArithmetic, queryDb,
    APPLIED_FIELDS, diffRows, jsonSafe,
} = require('../helpers/mirrorDrillWaits')
const { DEADLINE_BLOCKS, BURIAL_BLOCKS } = require('./config.test.js')
const { landResponseWindow } = require('./response_window.test.js')
const { FALLBACK_PROVIDER, resolveChainOnlyIds } = require('../helpers/at5ChainOnlySource')
const { snapshotWaitHook } = require('../helpers/at5ReplaySnapshots')

function replayVenueOpts (ctx) {
    return {
        label: 'at5chain', coin: 'dogecoin', hubCount: 1, indexerCount: 1,
        useEnvDecoderCredential: false, replayChain: true, freshIndexers: true,
        chainOnlyIndexers: [0], repoRoot: ctx.venue.repoRoot,
        keylessHubs: [0], beforeIndexers: snapshotWaitHook(ctx.venue, queryDb),
    }
}

async function startDogeReplay (ctx) {
    const venue = new AttestMirrorVenue(replayVenueOpts(ctx))
    ctx.chainDogeVenue = venue
    const up = await chainRail.withRail(ctx.dogeRail, async () => venue.start())
    assert.ok(up, 'AT5 chain-only DOGE replay venue did not start: ' + venue.unavailable)
    await chainRail.withRail(ctx.dogeRail, async () => waitForVenueIndexersAtTip(venue))
    return venue
}

async function waitForRebuiltRows (venue, ids) {
    const rebuilt = await untilOrClearDogeStall(async () => {
        const rows = []
        for (const id of ids) rows.push(await venue.hubMirrorRows(0, { requestId: id }))
        return { ok: rows.every((r) => r.length > 0), rows }
    }, { timeoutMs: 30 * 60 * 1000, intervalMs: 2000, tipProbe: venueTipProbe(venue, 0) })
    assert.ok(rebuilt.ok, 'the DOGE replay reached tip without rebuilding every response row: ' +
        jsonSafe((rebuilt.rows || []).map((rows) => rows.length)) + '\n' + venue.logTail('indexer0'))
}

async function settleMirrorFedRows (ctx, ids) {
    const maxBlocks = Math.max(1, widenArithmetic(DEADLINE_BLOCKS).safeCap - BURIAL_BLOCKS)
    for (const id of ids) {
        await waitForAppliedEverywhere(ctx.venue, id, null,
            { mineWhileWaiting: { perPoll: 1, maxBlocks } })
    }
}

// The attached hub is keyless and publishes no oracle round, so the BTC pair is seeded
// the way every other attached venue seeds its own.
function btcReplayVenueOpts (dogeVenue) {
    return attachedCoinVenueOpts(dogeVenue, {
        coin: 'bitcoin', label: 'at5chainbtc', indexerCount: 1,
        venue: { replayChain: true, freshIndexers: true, chainOnlyIndexers: [0], seedAttachedHubPrices: true },
    })
}

async function startBtcReplay (ctx, dogeVenue) {
    const opts = btcReplayVenueOpts(dogeVenue)
    const venue = new AttestMirrorVenue(opts)
    ctx.chainBtcVenue = venue
    const up = await venue.start()
    assert.ok(up, 'AT5 chain-only BTC replay venue did not start: ' + venue.unavailable)
    await waitForVenueIndexersAtTip(venue)
    return venue
}

async function assertReplayMatches (ctx, replay, ids) {
    const mismatches = []
    for (const id of ids) {
        const live = await readAppliedResponse(ctx.venue, 0, id)
        const rebuilt = await readAppliedResponse(replay, 0, id)
        if (!live || !rebuilt) mismatches.push({ requestId: id, live: !!live, rebuilt: !!rebuilt })
        else mismatches.push(...diffRows(live, rebuilt, APPLIED_FIELDS))
    }
    const liveState = await readContractState(ctx.venue, 0, ctx.contract.contractIndex)
    const rebuiltState = await readContractState(replay, 0, ctx.contract.contractIndex)
    for (const key of ['status_b1', 'status_b2']) {
        if (String(liveState[key]) !== String(rebuiltState[key])) {
            mismatches.push({ key, live: liveState[key], rebuilt: rebuiltState[key] })
        }
    }
    assert.deepStrictEqual(mismatches, [], 'chain-only replay mismatches: ' + jsonSafe(mismatches))
}

async function runChainOnlyReplayCase (ctx) {
    const { source, ids } = await resolveChainOnlyIds(
        ctx, () => landResponseWindow(ctx, FALLBACK_PROVIDER))
    console.log('AT5: chain-only replay compares ' + ids.length + ' request(s) from the ' + source + ' source')
    const dogeReplay = await startDogeReplay(ctx)
    await waitForRebuiltRows(dogeReplay, ids)
    await settleMirrorFedRows(ctx, ids)
    const btcReplay = await startBtcReplay(ctx, dogeReplay)
    await assertReplayMatches(ctx, btcReplay, ids)
    console.log('AT5: chain-only DOGE and BTC replays matched every carried callback with 0 mismatches')
}

module.exports = { runChainOnlyReplayCase, replayVenueOpts, btcReplayVenueOpts }
