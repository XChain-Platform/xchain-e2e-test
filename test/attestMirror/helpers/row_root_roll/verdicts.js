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
 * The judgements of the rolling-upgrade drill: who upgrades when, whether the
 * hubs left on the old release could still anchor by themselves, whether a batch
 * sequence was anchored twice, and whether the hubs hold the same batch.
 ********************************************************************/

/** The author first, then every other hub in index order. */
function upgradeOrder (hubCount, author) {
    if (!Number.isInteger(author) || author < 0 || author >= hubCount) {
        throw new Error('the author ' + author + ' is not one of the ' + hubCount + ' hubs')
    }
    return [author, ...Array.from({ length: hubCount }, (empty, i) => i).filter((i) => i !== author)]
}

function sum (weights, hubs) {
    return hubs.reduce((total, i) => total + weights.byHub[i], 0n)
}

/**
 * Whether `hubs` alone hold more than two thirds of the stake. `weights` carries the stake
 * of each hub and the total of the whole signing set, which may include keys this fleet
 * does not run.
 */
function formsQuorum (weights, hubs) {
    return 3n * sum(weights, hubs) > 2n * weights.total
}

/**
 * The hubs whose publisher is triggered after an upgrade step. A hub on the old release
 * still draws the stuck batch's sequence for its next archive. While the old hubs form a
 * quorum without any upgraded one, they can anchor that sequence again and no code in the
 * upgraded hubs can refuse it, so by default none of them is triggered in that window.
 */
function hubsToFlush (args) {
    const all = Object.keys(args.weights.byHub).map(Number)
    const old = all.filter((i) => !args.upgraded.includes(i))
    const exposed = formsQuorum(args.weights, old)
    return { exposed, hubs: exposed && !args.flushOldQuorum ? args.upgraded.slice() : all }
}

/** The batch sequences that more than one transaction anchored: [{seq, txids}]. */
function repeatedSequences (anchors) {
    const bySeq = new Map()
    for (const anchor of anchors) {
        const txids = bySeq.get(anchor.seq) || new Set()
        txids.add(anchor.txid)
        bySeq.set(anchor.seq, txids)
    }
    return [...bySeq].filter(([, txids]) => txids.size > 1)
        .map(([seq, txids]) => ({ seq, txids: [...txids].sort() }))
}

/**
 * Why the hubs do not all hold `expected` as the same anchored batch, one line per fault,
 * empty when they do. `held` maps hub index to that hub's row, or null.
 */
function batchFaults (held, expected) {
    const faults = []
    for (const i of Object.keys(held)) {
        const row = held[i]
        if (!row) {
            faults.push('hub ' + i + ' does not hold the batch')
            continue
        }
        for (const name of Object.keys(expected)) {
            if (String(row[name]) !== String(expected[name])) {
                faults.push('hub ' + i + ' holds ' + name + '=' + row[name] + ', expected ' + expected[name])
            }
        }
    }
    return faults
}

module.exports = { upgradeOrder, formsQuorum, hubsToFlush, repeatedSequences, batchFaults }
