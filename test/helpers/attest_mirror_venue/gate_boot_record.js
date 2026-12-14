'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

const crypto = require('crypto')

// The events codes an indexer keeps its consensus gate boot record under
// (xchain-indexer src/db/database/startup_assertions.js recordConsensusGateBoot).
const GATE_BOOT_CODES = Object.freeze(['CONSENSUS_GATE_HEIGHT', 'CONSENSUS_GATE_BOOT'])

function parseJson (text) {
    try { return JSON.parse(String(text)) } catch (e) { return undefined }
}

function batchWitness (canonical, gateHeights, appliedTip) {
    return crypto.createHash('sha256').update(canonical(gateHeights) + '\n' + String(appliedTip)).digest('hex')
}

/**
 * The edit that re-records one key of a gate boot record at `height` under a new batch
 * witness, or null when the record lacks the key, already holds `height`, or fails its own
 * witness (the indexer refuses that record itself, so it is left as found).
 *
 * @param {Array<{code: string, data: string, witness_hash: string}>} rows  both codes, id order
 * @param {string}   key        the gate key, `<table>.<constant>`
 * @param {number}   height     the value the booting indexer resolves for that key
 * @param {Function} canonical  the booting indexer tree's own consensus_rules_digest canonical()
 * @returns {{oldData: string, data: string, oldBatch: string, batch: string, from: *}|null}
 */
function planGateRowRewrite (rows, key, height, canonical) {
    const all = Array.isArray(rows) ? rows : []
    const markers = all.filter((r) => r.code === 'CONSENSUS_GATE_BOOT')
    if (!markers.length) return null
    const marker = markers[markers.length - 1]
    const oldBatch = String(marker.witness_hash || '')
    const head = parseJson(marker.data)
    if (!head || !Number.isInteger(head.count)) return null

    const heights = all.filter((r) => r.code === 'CONSENSUS_GATE_HEIGHT' && String(r.witness_hash || '') === oldBatch)
    const map = {}
    let oldData = null
    for (const r of heights) {
        const entry = parseJson(r.data)
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') return null
        map[entry[0]] = entry[1]
        if (entry[0] === key) oldData = String(r.data)
    }
    if (heights.length !== head.count || Object.keys(map).length !== head.count) return null
    if (batchWitness(canonical, map, head.applied_tip) !== oldBatch) return null
    if (oldData === null || canonical(map[key]) === canonical(height)) return null

    const from = map[key]
    map[key] = height
    return {
        oldData,
        data: JSON.stringify([key, height]),
        oldBatch,
        batch: batchWitness(canonical, map, head.applied_tip),
        from
    }
}

module.exports = { GATE_BOOT_CODES, planGateRowRewrite }
