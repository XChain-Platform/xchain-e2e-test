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
 * Price rows that make a row-root archive large on the wire.
 *
 * A FINALIZED announcement in v1.0.10 lists one identifier per archived row and
 * does not compress them, while the sign request carries the body gzipped. Many
 * near-identical price rows therefore grow the first frame and barely move the
 * second, which is the shape the oversize failure needs.
 *
 * A follower that does not hold a price row judges it by its signature quorum. A
 * row whose proof is a batch proof with no signatures is judged only against the
 * follower's own copy, so the same rows are written to every hub and no price
 * committee is needed.
 ********************************************************************/

const PAIRS_PER_ROUND = 200

const COLUMNS = ['round_number', 'coin_pair', 'price', 'reference_block', 'reference_chain',
    'block_timestamp', 'validator_count', 'consensus_round', 'consensus_proof', 'status',
    'source_chain', 'source_action_index', 'admit_block_btc', 'admit_block_ltc',
    'admit_block_doge', 'batch_block_time']

/**
 * The rows of one stage. `stage` separates the pair names and the rounds of
 * successive batches, so a later stage never touches a row an earlier one stamped.
 */
function buildPriceRows (args) {
    const { stage, rows, referenceBlock, blockTime } = args
    const list = []
    for (let n = 0; n < rows; n++) {
        const round = stage * 100 + Math.floor(n / PAIRS_PER_ROUND) + 1
        list.push({
            round_number: round,
            coin_pair: 'RR' + stage + 'N' + String(n % PAIRS_PER_ROUND).padStart(4, '0') + '/USD',
            price: '1.' + String(n).padStart(8, '0'),
            reference_block: referenceBlock,
            reference_chain: 'BTC',
            block_timestamp: blockTime,
            validator_count: 5,
            consensus_round: 1,
            consensus_proof: JSON.stringify({
                batch: { first_round: round, last_round: round, btc_block_height: referenceBlock },
                sigs: []
            }),
            status: 'finalized',
            source_chain: 'DOGE',
            source_action_index: null,
            admit_block_btc: null,
            admit_block_ltc: null,
            admit_block_doge: null,
            batch_block_time: blockTime
        })
    }
    return list
}

// Batched, because a single statement for the whole set would near the packet limit.
function insertStatements (dbName, rows, batch = 100) {
    const out = []
    for (let i = 0; i < rows.length; i += batch) {
        const slice = rows.slice(i, i + batch)
        out.push({
            sql: 'INSERT INTO `' + dbName + '`.price_snapshots (' + COLUMNS.join(', ') + ') VALUES ' +
                slice.map(() => '(' + COLUMNS.map(() => '?').join(', ') + ')').join(', '),
            params: slice.flatMap((row) => COLUMNS.map((name) => row[name]))
        })
    }
    return out
}

/**
 * Stamps every pending price row as already archived. The venue seeds its prices with an
 * empty finalized proof, which every co-signer refuses, so one such row left pending
 * would defer every root archive in the drill.
 */
function settleSeededPricesStatement (dbName, batchSeq) {
    return {
        sql: 'UPDATE `' + dbName + '`.price_snapshots SET batch_seq = ?, archived_status = status, ' +
            'archived_batch_block_time = batch_block_time, archived_proof_sha = SHA2(consensus_proof, 256), ' +
            'archived_reference_block = reference_block, archived_source_action_index = source_action_index ' +
            'WHERE consensus_proof = ? AND batch_seq IS NULL',
        params: [batchSeq, '[]']
    }
}

module.exports = { PAIRS_PER_ROUND, COLUMNS, buildPriceRows, insertStatements, settleSeededPricesStatement }
