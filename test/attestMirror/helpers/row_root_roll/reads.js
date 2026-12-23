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
 * Reads of the row-root drill: each hub's own database, and the DOGE ledger the
 * attached DOGE indexer builds from the chain.
 ********************************************************************/

const assert = require('assert')
const crypto = require('crypto')
const path = require('path')

const { queryVenueDb } = require('../mirrorDrillFixture')
const { hubSource } = require('./config')

const NETWORK = 'regtest'
const BATCH_COLUMNS = 'row_root, author, batch_seq, row_count, match_count, status, anchor_txid'

const hubQuery = (ctx, i, sql, params) => queryVenueDb(ctx.venue, ctx.venue.hubs[i].dbName, sql, params)

function dogeQuery (ctx, sql, params) {
    return queryVenueDb(ctx.venue, ctx.dogeVenue.indexers[0].indexerDbName, sql, params)
}

function readBatches (ctx, i, status) {
    return hubQuery(ctx, i, 'SELECT ' + BATCH_COLUMNS + ' FROM anchor_root_batches ' +
        'WHERE network = ? AND status = ? ORDER BY batch_seq', [NETWORK, status])
}

/** One batch as hub `i` holds it, with digests of its body and leaves, or null. */
async function readBatch (ctx, i, rowRoot) {
    const rows = await hubQuery(ctx, i, 'SELECT ' + BATCH_COLUMNS + ', SHA2(body_json, 256) AS body_sha ' +
        'FROM anchor_root_batches WHERE network = ? AND row_root = ?', [NETWORK, rowRoot])
    if (!rows.length) return null
    const leaves = await hubQuery(ctx, i, 'SELECT leaf_index, kind, row_key, row_json, leaf_hash ' +
        'FROM anchor_root_rows WHERE network = ? AND row_root = ? ORDER BY leaf_index', [NETWORK, rowRoot])
    const digest = crypto.createHash('sha256')
    for (const leaf of leaves) {
        digest.update([leaf.leaf_index, leaf.kind, leaf.row_key, leaf.row_json, leaf.leaf_hash].join('|') + '\n')
    }
    return Object.assign({}, rows[0], { leaves_sha: digest.digest('hex') })
}

async function readBatchEverywhere (ctx, rowRoot, hubs) {
    const held = {}
    for (const i of hubs) held[i] = await readBatch(ctx, i, rowRoot)
    return held
}

/**
 * The next batch sequence hub `i`'s tables give, through the new release's own statement,
 * so this read cannot drift from the one the publisher makes.
 */
async function readNextSeq (ctx, i) {
    const db = require(path.join(hubSource(ctx.newRoot), 'src', 'db', 'cross_chain.js'))
    const rows = await db.getNextAnchorBatchSeq.call({ doQuery: (sql, params) => hubQuery(ctx, i, sql, params) })
    return Number(rows[0].next_seq)
}

/** The newest finalized checkpoint snapshot block hub `i` holds for `chain`. */
async function readCheckpointBlock (ctx, i, chain) {
    const rows = await hubQuery(ctx, i, 'SELECT MAX(snapshot_block) AS block FROM state_checkpoints ' +
        'WHERE network = ? AND chain = ?', [NETWORK, chain])
    return rows[0].block === null ? -1 : Number(rows[0].block)
}

/** The checkpoints of `sections` that hub `i` holds, with the anchor each is stamped with. */
async function readStamps (ctx, i, sections) {
    const out = []
    for (const s of sections) {
        const rows = await hubQuery(ctx, i, 'SELECT chain, checkpoint_seq, anchor_txid FROM state_checkpoints ' +
            'WHERE network = ? AND chain = ? AND checkpoint_seq = ?', [NETWORK, s.chain, s.checkpoint_seq])
        out.push(...rows)
    }
    return out
}

function readAnchoredSections (ctx, i, txid) {
    return hubQuery(ctx, i, 'SELECT chain, checkpoint_seq FROM state_checkpoints ' +
        'WHERE network = ? AND anchor_txid = ? ORDER BY chain', [NETWORK, txid])
}

/** How hub `i` stamped the price rows of one stage: [{batch_seq, n, pending}]. */
function readPriceStamps (ctx, i, stage) {
    return hubQuery(ctx, i, 'SELECT batch_seq, COUNT(*) AS n, SUM(archive_pending) AS pending FROM price_snapshots ' +
        'WHERE coin_pair LIKE ? GROUP BY batch_seq ORDER BY batch_seq', ['RR' + stage + 'N%'])
}

const amountUnits = (text) => {
    const [whole, fraction] = String(text).split('.')
    return BigInt(whole + String(fraction || '').padEnd(8, '0').slice(0, 8))
}

/** Each hub's stake in the newest archive signing set hub 0 recorded, and the set's total. */
async function readSigningWeights (ctx) {
    const rows = await hubQuery(ctx, 0, "SELECT signing_pubkey, amount FROM capability_snapshots WHERE capability = 'archive_publish' " +
        "AND snapshot_block = (SELECT MAX(snapshot_block) FROM capability_snapshots WHERE capability = 'archive_publish')", [])
    assert.ok(rows.length, 'hub 0 recorded no archive signing set')
    const byHub = {}
    for (const hub of ctx.venue.hubs) byHub[hub.index] = 0n
    let total = 0n
    for (const row of rows) {
        const units = amountUnits(row.amount)
        const hub = ctx.venue.hubs.find((h) => h.pubkey.toLowerCase() === String(row.signing_pubkey).toLowerCase())
        total += units
        if (hub) byHub[hub.index] += units
    }
    return { byHub, total }
}

/** The highest archive sequence the DOGE ledger already carries, 0 when it has none. */
async function readLedgerSeqFloor (ctx) {
    const rows = await dogeQuery(ctx, 'SELECT MAX(match_batch_seq) AS seq FROM anchor_actions WHERE version <> 2', [])
    return Number(rows[0].seq || 0)
}

async function readLedgerMark (ctx) {
    const rows = await dogeQuery(ctx, 'SELECT MAX(action_index) AS mark FROM anchor_actions', [])
    return Number(rows[0].mark || 0)
}

/** Every archive anchor DOGE indexed since the drill began: root form and otherwise. */
async function readAnchors (ctx) {
    const rows = await dogeQuery(ctx, 'SELECT a.action_index, a.version, a.match_batch_seq, a.row_root, a.row_count, ' +
        's.status, it.hash FROM anchor_actions a JOIN actions ac ON ac.action_index = a.action_index ' +
        'JOIN transactions t ON t.tx_index = ac.tx_index JOIN index_transactions it ON it.id = t.tx_hash_id ' +
        'LEFT JOIN index_statuses s ON s.id = a.status_id ' +
        'WHERE a.match_batch_seq IS NOT NULL AND a.version <> 2 AND a.action_index > ? ORDER BY a.action_index',
    [ctx.ledgerMark])
    return rows.map((row) => ({
        seq: Number(row.match_batch_seq), txid: String(row.hash), status: String(row.status),
        version: Number(row.version), rowRoot: row.row_root === null ? null : String(row.row_root),
        rowCount: row.row_count === null ? null : Number(row.row_count)
    }))
}

module.exports = {
    NETWORK, hubQuery, readBatches, readBatch, readBatchEverywhere, readNextSeq, readCheckpointBlock,
    readStamps, readAnchoredSections, readPriceStamps, readSigningWeights, readLedgerSeqFloor,
    readLedgerMark, readAnchors
}
