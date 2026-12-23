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
 * Boots the row-root drill: five hubs on the old release, each with its own funded
 * DOGE wallet and the shipped reference signer, and one DOGE indexer that follows
 * hub 0 and reads the chain the anchors land on.
 *
 * The DOGE indexer can only attach to running hubs, and the hubs need its address to
 * see the DOGE tip, so the hubs start first and are restarted once with it.
 ********************************************************************/

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { AttestMirrorVenue, attachedCoinVenueOpts } = require('../../../helpers/attestMirrorVenue')
const chainRail = require('../../../helpers/chainRail')
const { provisionDrillIdentities, waitForVenueIndexersAtTip } = require('../mirrorDrillFixture')
const { stageDogeSigner } = require('../../at5_batch_replay.test/signer.test.js')
const { HUB_COUNT, GATES, HUB_ENV } = require('./config')
const { settleSeededPricesStatement } = require('./price_rows')
const { createSocketRecorder } = require('./socket_log')
const { restartHub, startTipFeed } = require('./fleet')
const reads = require('./reads')

const hubIndexes = Array.from({ length: HUB_COUNT }, (empty, i) => i)

/** One wallet, signer and data directory per hub: a hub tracks its own spent sequences by address. */
async function hubSigners (ctx) {
    ctx.dogeRail = await chainRail.createRail('dogecoin', 'regtest')
    ctx.scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-row-root-roll-'))
    const env = {}
    for (const i of hubIndexes) {
        const signer = await stageDogeSigner('rowroot' + i, ctx.dogeRail)
        const dataDir = path.join(ctx.scratch, 'hub' + i)
        fs.mkdirSync(dataDir)
        ctx.signerDirs.push(signer.signerDir)
        env[i] = Object.assign({}, signer.env, { HUB_DATA_DIR: dataDir, ATTEST_BATCH_PUBLISH_ENABLED: 'false' })
    }
    return env
}

async function startHubs (ctx) {
    const staked = await provisionDrillIdentities({ label: 'rowroot', count: HUB_COUNT })
    assert.deepStrictEqual(staked.observers, [], 'FAILED DRIVE (not a skip): ' + staked.observers.length +
        ' hub(s) got no seated key; a hub outside the signing set never stores a root batch it could be stuck on')
    const hubEnv = await hubSigners(ctx)
    ctx.venue = new AttestMirrorVenue({
        label: 'rowroot',
        hubCount: HUB_COUNT,
        indexerCount: 1,
        freshIndexers: true,
        identities: staked.identities,
        hubRepoRoots: hubIndexes.map(() => ctx.oldRoot),
        regtestGates: GATES,
        hubExtraEnv: HUB_ENV,
        hubEnv
    })
    assert.ok(await ctx.venue.start(), 'FAILED DRIVE (not a skip): the hub venue did not start: ' + ctx.venue.unavailable)
    for (const i of hubIndexes) {
        ctx.recorders[i] = createSocketRecorder()
        ctx.recorders[i].attach(ctx.venue.hubs[i].proc)
    }
}

async function startDogeIndexer (ctx) {
    ctx.dogeVenue = await chainRail.withRail(ctx.dogeRail, async () => {
        const venue = new AttestMirrorVenue(attachedCoinVenueOpts(ctx.venue, {
            coin: 'dogecoin', label: 'rowrootdoge', venue: { freshIndexers: true }
        }))
        assert.ok(await venue.start(), 'FAILED DRIVE (not a skip): the DOGE indexer did not start: ' + venue.unavailable)
        return venue
    })
    await waitForVenueIndexersAtTip(ctx.dogeVenue)
}

async function pointHubsAtIndexers (ctx) {
    const doge = ctx.dogeVenue.indexers[0].apiUrl
    const btc = ctx.venue['_live'].btcOracle.url
    for (const i of hubIndexes) {
        await restartHub(ctx, i, { env: { DOGE_INDEXER_API_URL: doge, DOGE_INDEXER_URL: doge, BTC_INDEXER_URL: btc } })
    }
}

/**
 * Retire the venue's own seeded prices from the archive, at the ledger's highest sequence, so
 * the drill's first batch is the next unused one on DOGE.
 */
async function settleSeededPrices (ctx) {
    const floor = await reads.readLedgerSeqFloor(ctx)
    for (const i of hubIndexes) {
        const statement = settleSeededPricesStatement(ctx.venue.hubs[i].dbName, floor)
        const result = await reads.hubQuery(ctx, i, statement.sql, statement.params)
        assert.ok(Number(result.affectedRows) > 0, 'hub ' + i + ' holds no seeded price row to carry the sequence floor')
    }
    ctx.ledgerMark = await reads.readLedgerMark(ctx)
    return floor
}

async function bootFleet (ctx) {
    ctx.btcNode = nodeConnector
    await startHubs(ctx)
    await startDogeIndexer(ctx)
    const floor = await settleSeededPrices(ctx)
    await pointHubsAtIndexers(ctx)
    assert.deepStrictEqual(await startTipFeed(ctx), [], 'hub(s) refused the BTC tip and would lead no checkpoint')
    console.log('RR fleet up: old ' + ctx.oldRoot + ', new ' + ctx.newRoot + ', first batch follows sequence ' + floor)
}

async function stopFleet (ctx) {
    if (ctx.tipFeeder) clearInterval(ctx.tipFeeder)
    if (ctx.dogeVenue) await ctx.dogeVenue.stop()
    if (ctx.venue) await ctx.venue.stop()
    for (const dir of [ctx.scratch, ...ctx.signerDirs]) if (dir) fs.rmSync(dir, { recursive: true, force: true })
}

module.exports = { bootFleet, stopFleet }
