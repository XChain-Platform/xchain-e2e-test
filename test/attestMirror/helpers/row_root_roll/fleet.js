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
 * Operations of the row-root drill on a running fleet: moving the chains until a
 * checkpoint finalizes, asking publishers to flush, restarting a hub on the same
 * or another release, and seeding a price batch.
 ********************************************************************/

const assert = require('assert')

const { until, mineBtcKeepingDogeAlive, mineDogeBlocks } = require('../mirrorDrillWaits')
const { CHECKPOINT_INTERVAL_BLOCKS, DOGE_CONFIRMATIONS, PAYLOAD_LIMIT, PRICE_ROWS } = require('./config')
const { buildPriceRows, insertStatements } = require('./price_rows')
const reads = require('./reads')

const CHECKPOINT_CHAINS = ['BTC', 'DOGE']
const FLUSH_TIMEOUT_MS = 5 * 60 * 1000
const CHECKPOINT_WAIT_MS = 60 * 1000
const CHECKPOINT_TRIES = 8
const TIP_FEED_MS = 3000

const allHubs = (ctx) => ctx.venue.hubs.map((hub) => hub.index)

function call (hub, method, params, timeoutMs) {
    return hub.connector['_call']({ jsonrpc: '2.0', id: Date.now(), method, params }, timeoutMs)
}

/**
 * Keep every running hub on the current BTC tip, as a co-located indexer does in production.
 * Reads the BTC node captured before any chain switch, because the harness globals point at
 * DOGE while DOGE blocks are mined.
 */
function startTipFeed (ctx) {
    let busy = false
    const push = async () => {
        const height = Number(await ctx.btcNode.getBlockCount())
        const block = await ctx.btcNode.getBlock(await ctx.btcNode.getBlockHash(height))
        const params = { coin: 'BTC', network: ctx.venue.network, block_height: height, block_time: Number(block.time) }
        const refused = []
        for (const hub of ctx.venue.hubs) {
            if (!hub.connector) continue
            const result = await call(hub, 'pushchaintip', params, 10000).catch((e) => ({ error: e.message }))
            if (!result || result.error || String(result.status) !== 'success') refused.push(hub.index)
        }
        return refused
    }
    ctx.tipFeeder = setInterval(() => {
        if (busy) return
        busy = true
        push().catch((e) => console.log('RR tip feed failed: ' + e.message)).then(() => { busy = false })
    }, TIP_FEED_MS)
    return push()
}

/**
 * Mine until every hub holds a newer finalized checkpoint of both chains, and return the
 * block each reached. Rotation can put a slot on a hub that is still reconnecting, so a
 * missed interval is followed by another within a bound.
 */
async function finalizeCheckpoint (ctx, label) {
    const hubs = allHubs(ctx)
    const read = async () => {
        const seen = {}
        for (const i of hubs) {
            for (const chain of CHECKPOINT_CHAINS) seen[i + '/' + chain] = await reads.readCheckpointBlock(ctx, i, chain)
        }
        return seen
    }
    const before = await read()
    const floor = Math.max(...Object.values(before))
    let last = before
    for (let t = 1; t <= CHECKPOINT_TRIES; t++) {
        await mineBtcKeepingDogeAlive(CHECKPOINT_INTERVAL_BLOCKS)
        const seen = await until(async () => {
            last = await read()
            return { ok: Object.values(last).every((block) => block > floor) }
        }, CHECKPOINT_WAIT_MS, 2000)
        if (seen.ok) {
            console.log('RR ' + label + ': every hub finalized BTC and DOGE checkpoints past block ' + floor + ' (try ' + t + ')')
            return last
        }
    }
    assert.fail(label + ': no checkpoint past block ' + floor + ' finalized on every hub; newest per hub ' + JSON.stringify(last))
}

/** Ask each hub in turn to publish, stopping at the one that anchored. */
async function flush (ctx, hubs) {
    for (const i of hubs) {
        const result = await call(ctx.venue.hubs[i], 'anchorflush', {}, FLUSH_TIMEOUT_MS)
        assert.ok(result && !result.error, 'hub ' + i + ' refused the flush: ' + JSON.stringify(result))
        if (result.anchored && result.anchored.length) return { hub: i, anchored: result.anchored }
        if (result.skipped) console.log('RR hub ' + i + ' skipped its flush: ' + result.skipped)
    }
    return null
}

/** The root batches some hub holds as anchored above `afterSeq`, lowest first. */
async function anchoredAbove (ctx, afterSeq) {
    const found = new Map()
    for (const i of allHubs(ctx)) {
        for (const row of await reads.readBatches(ctx, i, 'anchored')) {
            if (Number(row.batch_seq) > afterSeq) found.set(String(row.row_root), row)
        }
    }
    return [...found.values()].sort((a, b) => Number(a.batch_seq) - Number(b.batch_seq))
}

/** Bury what was just broadcast deep enough for every hub to act on it. */
const bury = () => mineDogeBlocks(DOGE_CONFIRMATIONS + 2)

/**
 * Wait until DOGE has indexed `txid`, as a valid root-form anchor of `batch`.
 */
async function waitForLedgerAnchor (ctx, batch) {
    let mine = null
    const seen = await until(async () => {
        mine = (await reads.readAnchors(ctx)).find((a) => a.txid === String(batch.anchor_txid))
        if (!mine) await mineDogeBlocks(1)
        return { ok: Boolean(mine) }
    }, 5 * 60 * 1000, 3000)
    assert.ok(seen.ok, 'DOGE never indexed the anchor ' + batch.anchor_txid + ' of batch ' + batch.batch_seq)
    assert.deepStrictEqual(mine, {
        seq: Number(batch.batch_seq), txid: String(batch.anchor_txid), status: 'valid', version: 3,
        rowRoot: String(batch.row_root), rowCount: Number(batch.row_count)
    }, 'the anchor of batch ' + batch.batch_seq + ' is not a valid row-root anchor on DOGE')
    return mine
}

/** Write one stage of price rows into every hub database and check that each holds all of them. */
async function seedPrices (ctx, stage) {
    const rows = buildPriceRows({
        stage, rows: PRICE_ROWS, referenceBlock: Number(await ctx.btcNode.getBlockCount()),
        blockTime: Math.floor(Date.now() / 1000)
    })
    for (const i of allHubs(ctx)) {
        for (const statement of insertStatements(ctx.venue.hubs[i].dbName, rows)) {
            await reads.hubQuery(ctx, i, statement.sql, statement.params)
        }
        const [count] = await reads.hubQuery(ctx, i,
            'SELECT COUNT(*) AS n FROM price_snapshots WHERE coin_pair LIKE ? AND archive_pending = 1', ['RR' + stage + 'N%'])
        assert.strictEqual(Number(count.n), PRICE_ROWS, 'hub ' + i + ' does not hold stage ' + stage + ' as pending rows')
    }
    return rows
}

/** Assert a hub process runs from `root` and still carries the lowered payload limit. */
function assertRunsFrom (ctx, i, root) {
    assert.strictEqual(ctx.venue.hubRepoRoot(i), root, 'hub ' + i + ' is recorded on another tree')
    assert.ok(ctx.venue.hubs[i].proc.spawnargs.some((arg) => String(arg).startsWith(root + '/')),
        'hub ' + i + ' was not spawned from ' + root)
    const env = Object.assign({}, ctx.venue.hubExtraEnv, ctx.venue.hubEnv[i])
    assert.strictEqual(env.P2P_MAX_PAYLOAD, String(PAYLOAD_LIMIT), 'hub ' + i + ' lost the lowered payload limit')
}

/** Restart hub `i`, optionally on another release or with more environment. */
async function restartHub (ctx, i, change = {}) {
    await ctx.venue.stopHub(i)
    if (change.root) ctx.venue.setHubRepoRoot(i, change.root)
    if (change.env) ctx.venue.setHubEnv(i, change.env)
    const mark = ctx.recorders[i].mark()
    await ctx.venue.startHub(i)
    ctx.recorders[i].attach(ctx.venue.hubs[i].proc)
    assertRunsFrom(ctx, i, change.root || ctx.venue.hubRepoRoot(i))
    return mark
}

module.exports = {
    allHubs, startTipFeed, finalizeCheckpoint, flush, anchoredAbove, bury, waitForLedgerAnchor,
    seedPrices, restartHub, assertRunsFrom
}
