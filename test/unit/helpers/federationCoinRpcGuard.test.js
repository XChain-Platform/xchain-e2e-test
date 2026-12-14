'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A federation suite that needs the coin node's RPC URL must not skip on a venue that
// requires federation: a skip exits 0 and reads as a pass while proving nothing. Pinned
// with a mocha context stub, no chain and no venue.

const assert = require('assert')
const fs     = require('fs')
const path   = require('path')

const { requireCoinRpc } = require('../../helpers/federationGuards')

function fakeCtx() {
    return { skipped: false, skip() { this.skipped = true } }
}

function withRequireFederation(value, fn) {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'E2E_REQUIRE_FEDERATION')
    const prev = process.env.E2E_REQUIRE_FEDERATION
    if (value === undefined) delete process.env.E2E_REQUIRE_FEDERATION
    else process.env.E2E_REQUIRE_FEDERATION = value
    const warn = console.warn
    console.warn = () => {}
    try { return fn() } finally {
        console.warn = warn
        if (had) process.env.E2E_REQUIRE_FEDERATION = prev
        else delete process.env.E2E_REQUIRE_FEDERATION
    }
}

describe('federationGuards: coin RPC URL guard', function () {
    it('proceeds when the URL is present, with the flag set or not', () => {
        for (const flag of [undefined, '1']) {
            withRequireFederation(flag, () => {
                const ctx = fakeCtx()
                assert.strictEqual(requireCoinRpc(ctx, 'http://u:p@127.0.0.1:1', 'FULLNODE_BTC_RPC_URL'), true)
                assert.strictEqual(ctx.skipped, false)
            })
        }
    })

    it('skips an absent URL when federation is not required', () => {
        withRequireFederation(undefined, () => {
            const ctx = fakeCtx()
            assert.strictEqual(requireCoinRpc(ctx, '', 'FULLNODE_BTC_RPC_URL'), false)
            assert.strictEqual(ctx.skipped, true)
        })
    })

    it('fails an absent URL, naming the variable, when E2E_REQUIRE_FEDERATION is 1 or true', () => {
        for (const flag of ['1', 'true']) {
            withRequireFederation(flag, () => {
                const ctx = fakeCtx()
                assert.throws(() => requireCoinRpc(ctx, '', 'FULLNODE_BTC_RPC_URL'),
                    /E2E_REQUIRE_FEDERATION is set but FULLNODE_BTC_RPC_URL is not set/)
                assert.strictEqual(ctx.skipped, false)
            })
        }
    })

    it('is what the node-proof suite calls for FULLNODE_BTC_RPC_URL', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', '..', 'federation', 'multi_hub_node_proof.test.js'), 'utf8')
        assert.match(source, /requireCoinRpc\(this, COIN_RPC, 'FULLNODE_BTC_RPC_URL'\)/)
        assert.doesNotMatch(source, /FULLNODE_BTC_RPC_URL not set/)
    })
})
