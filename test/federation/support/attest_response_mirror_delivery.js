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

module.exports = {
    REGTEST_RESPONSE_MIRROR_CONFIG,
    RESPONSE_COLUMNS,
    waitForHubResponseRows,
    mirrorResponseToIndexer
}
