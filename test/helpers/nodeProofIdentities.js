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

module.exports = {
    FIXED_SEEDS,
    GENESIS_VERIFIERS,
    assertGenesisVerifierIdentities,
    seedGenesisVerifierEnv,
}
