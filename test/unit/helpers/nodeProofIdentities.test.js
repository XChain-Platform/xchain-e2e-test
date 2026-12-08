// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict'

const assert = require('assert')
const fs = require('fs')
const nodeTest = require('node:test')
const path = require('path')
const {
    FIXED_SEEDS,
    GENESIS_VERIFIERS,
    assertGenesisVerifierIdentities,
    seedGenesisVerifierEnv,
} = require('../../helpers/nodeProofIdentities')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it
const NODEPROOF_SUITE = path.resolve(__dirname, '..', '..', 'federation', 'multi_hub_node_proof.test.js')

describe('NODEPROOF fixed identities', function () {
    it('keeps three deterministic seeds and the two configured genesis verifiers', function () {
        assert.deepStrictEqual(FIXED_SEEDS, ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32)])
        assert.strictEqual(GENESIS_VERIFIERS.length, 2)
        assert.doesNotThrow(() => assertGenesisVerifierIdentities(
            GENESIS_VERIFIERS.map(pubkeyHex => ({ pubkeyHex }))))
    })

    it('refuses an identity set that drifted from the stack configuration', function () {
        const drifted = GENESIS_VERIFIERS.map(pubkeyHex => ({ pubkeyHex }))
        drifted[1] = { pubkeyHex: 'ff'.repeat(32) }
        assert.throws(() => assertGenesisVerifierIdentities(drifted),
            /fixed seeds no longer match the configured genesis verifier set/)
    })

    it('seeds the hub registry override from the shared verifier set', function () {
        const target = {}
        seedGenesisVerifierEnv(target)
        assert.strictEqual(target.FULLNODE_GENESIS_VERIFIERS, GENESIS_VERIFIERS.join(','))
    })

    it('seeds the mocha environment before loading the in-process hub harness', function () {
        const source = fs.readFileSync(NODEPROOF_SUITE, 'utf8')
        const seed = source.indexOf('seedGenesisVerifierEnv(process.env)')
        const hubLoad = source.indexOf("require('../helpers/multiValidatorHubHelper')")
        assert.ok(seed >= 0, 'NODEPROOF suite does not seed the hub registry environment')
        assert.ok(hubLoad > seed, 'NODEPROOF suite loads the hub harness before seeding its registry environment')
    })
})
