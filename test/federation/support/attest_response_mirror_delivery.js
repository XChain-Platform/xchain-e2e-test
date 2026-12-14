'use strict'

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

const RESPONSE_COLUMNS = Object.freeze([
    'network', 'request_id', 'request_action_index', 'request_block_index',
    'provider_id', 'status', 'response_payload', 'response_hash', 'meta',
    'effective_time', 'admit_block_btc', 'signer_pubkeys', 'signatures',
    'widen', 'batch_action_index', 'finalized_at'
])

const REGTEST_RESPONSE_MIRROR_CONFIG = Object.freeze({
    ATTEST_RESPONSE_FORWARD_S_OVERRIDE: 2
})

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

async function responseRowFromHub(hub, network, requestId) {
    const rows = await hub.db.doQuery(
        'SELECT * FROM attestation_responses ' +
        'WHERE network = ? AND request_id = ? AND status = \'ok\' ' +
        'ORDER BY effective_time ASC, response_hash ASC LIMIT 1',
        [network, requestId]
    )
    return rows && rows.length ? rows[0] : null
}

// How many ok response rows these hubs hold for a request. An absence drill reads this beside
// the on-chain count, because a mirror-era response never reaches the attests table.
async function countHubResponseRows(options) {
    const requestId = String(options.requestId || '').toLowerCase()
    const network = options.network || 'regtest'
    const counts = await Promise.all((options.hubs || []).map(async (hub) => {
        const rows = await hub.db.doQuery(
            'SELECT COUNT(*) AS n FROM attestation_responses ' +
            'WHERE network = ? AND request_id = ? AND status = \'ok\'',
            [network, requestId]
        )
        return rows && rows.length ? Number(rows[0].n) : 0
    }))
    return counts.reduce((sum, n) => sum + n, 0)
}

// A production indexer follows one hub, while this PBFT drill owns every hub in
// its mesh. Requiring the row on all of them proves the finalized artifact was
// retained across the federation before one copy enters the consumer seam.
async function waitForHubResponseRows(options) {
    const hubs = options.hubs || []
    const requestId = String(options.requestId || '').toLowerCase()
    const network = options.network || 'regtest'
    const timeoutMs = options.timeoutMs || 180000
    const pollMs = options.pollMs || 1000
    const now = options.now || Date.now
    const sleep = options.sleep || delay
    const deadline = now() + timeoutMs
    let rows = []

    do {
        rows = await Promise.all(hubs.map((hub) => responseRowFromHub(hub, network, requestId)))
        if (rows.length > 0 && rows.every(Boolean)) return rows
        if (now() >= deadline) break
        await sleep(pollMs)
    } while (now() < deadline)

    throw new Error('timed out waiting for hub response rows ' +
        rows.map((row) => row ? 1 : 0).join(',') + ' for request ' + requestId)
}

// Reproduce HubDbSync's attestation_responses apply rule without starting a
// second indexer in this federation drill. The hub-local stream id is omitted;
// every signed field is copied and only the unsigned batch link is updatable.
async function mirrorResponseToIndexer(indexerDatabase, row) {
    const columns = RESPONSE_COLUMNS.map((column) => '`' + column + '`').join(', ')
    const placeholders = RESPONSE_COLUMNS.map(() => '?').join(', ')
    const sql = 'INSERT INTO attestation_responses (' + columns + ') VALUES (' + placeholders + ') ' +
        'ON DUPLICATE KEY UPDATE batch_action_index = VALUES(batch_action_index)'
    const connection = await indexerDatabase.getConnection()
    try {
        return await connection.query(sql, RESPONSE_COLUMNS.map((column) => row[column]))
    } finally {
        await connection.release()
    }
}

// The indexer binds a mirrored row at the first block whose block_time is at
// or past the row's effective_time, and a regtest chain only advances when this
// test mines. Waiting on a chain that stopped one second short of the row never
// binds it, so mine one block at a time (letting the wall clock move between
// blocks) until the indexer's newest block time reaches effective_time.
async function readIndexerTip(indexerDatabase) {
    const connection = await indexerDatabase.getConnection()
    try {
        const rows = await connection.query(
            'SELECT block_index, block_time FROM blocks ORDER BY block_index DESC LIMIT 1'
        )
        return rows && rows.length
            ? { blockIndex: Number(rows[0].block_index), blockTime: Number(rows[0].block_time) }
            : { blockIndex: -1, blockTime: 0 }
    } finally {
        await connection.release()
    }
}

async function mineUntilRowBindable(options) {
    const effectiveTime = Number(options.effectiveTime)
    if (!Number.isFinite(effectiveTime)) throw new Error('effective_time is not a number: ' + options.effectiveTime)
    const mineBlocks = options.mineBlocks
    const readTip = options.readTip || (() => readIndexerTip(options.indexerDatabase))
    const minBlocks = options.minBlocks || 1
    const maxBlocks = Math.max(options.maxBlocks || 12, minBlocks)
    const timeoutMs = options.timeoutMs || 180000
    const pollMs = options.pollMs || 1000
    const now = options.now || Date.now
    const sleep = options.sleep || delay
    const deadline = now() + timeoutMs
    let mined = 0
    let tip = await readTip()

    // A block that predates the mirrored row cannot bind it, so minBlocks are
    // always mined here and the time check only decides whether to add more.
    while (mined < minBlocks || tip.blockTime < effectiveTime) {
        if (mined >= maxBlocks || now() >= deadline) {
            throw new Error('mirrored row effective_time ' + effectiveTime + ' not reached after ' + mined +
                ' blocks: newest indexed block ' + tip.blockIndex + ' has block_time ' + tip.blockTime)
        }
        const before = tip.blockIndex
        await mineBlocks(1)
        mined++
        // Wait for the indexer to apply the block before judging its time, else
        // the old tip reads as a miss and the loop mines a block it did not need.
        do {
            await sleep(pollMs)
            tip = await readTip()
        } while (tip.blockIndex <= before && now() < deadline)
    }

    return { blocksMined: mined, blockIndex: tip.blockIndex, blockTime: tip.blockTime }
}

module.exports = {
    REGTEST_RESPONSE_MIRROR_CONFIG,
    RESPONSE_COLUMNS,
    waitForHubResponseRows,
    countHubResponseRows,
    mirrorResponseToIndexer,
    readIndexerTip,
    mineUntilRowBindable
}
