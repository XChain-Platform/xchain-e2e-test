/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

'use strict'

const assert = require('assert')

const FIXED_SEEDS = Object.freeze([
    '01'.repeat(32),
    '02'.repeat(32),
    '03'.repeat(32),
])

const GENESIS_VERIFIERS = Object.freeze([
    '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c',
    '8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394',
])

function assertGenesisVerifierIdentities (identities) {
    const actual = identities.slice(0, GENESIS_VERIFIERS.length)
        .map(identity => identity.pubkeyHex.toLowerCase())
    assert.deepStrictEqual(actual, GENESIS_VERIFIERS,
        'NODEPROOF fixed seeds no longer match the configured genesis verifier set')
}

function seedGenesisVerifierEnv (target = process.env) {
    target.FULLNODE_GENESIS_VERIFIERS = GENESIS_VERIFIERS.join(',')
}

// The registry fixes the NODEPROOF challenge cadence at 144 blocks, whatever
// CHALLENGE_INTERVAL_BLOCKS an older checkout was handed, and a verdict exists
// only for the epoch a tip crosses into. One block per poll never covers that
// distance inside a poll deadline, so the drill mines the whole distance.
const NODEPROOF_EPOCH_BLOCKS = 144

// Blocks to mine so the tip reaches the epoch after the newest passing one. Zero
// when no epoch has passed yet (the first boundary is already being worked) or
// the tip is already there.
function blocksToNextEpoch (tip, lastPassedEpoch, interval = NODEPROOF_EPOCH_BLOCKS) {
    if (lastPassedEpoch === null || lastPassedEpoch === undefined) return 0
    return Math.max(0, Number(lastPassedEpoch) + interval - Number(tip))
}

module.exports = {
    NODEPROOF_EPOCH_BLOCKS,
    blocksToNextEpoch,
    FIXED_SEEDS,
    GENESIS_VERIFIERS,
    assertGenesisVerifierIdentities,
    seedGenesisVerifierEnv,
}
