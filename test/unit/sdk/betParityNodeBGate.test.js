'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const { gateNodeB } = require('../../sdk/betParity.sdk.test/support/node_b_gate')

function fakeContext() {
    return { skipped: false, skip() { this.skipped = true } }
}

describe('BET parity node B gate', function () {
    it('skips only when no database is named', async function () {
        const context = fakeContext()
        let pinged = false
        await gateNodeB(context, {
            dbName: '', log: () => {}, ping: () => { pinged = true; return true },
        })
        assert.strictEqual(context.skipped, true)
        assert.strictEqual(pinged, false)
    })

    it('continues when the named database responds', async function () {
        const context = fakeContext()
        assert.strictEqual(await gateNodeB(context, {
            dbName: 'node_b', host: '127.0.0.1', port: 3306, ping: async () => true,
        }), true)
        assert.strictEqual(context.skipped, false)
    })

    it('fails with the connection details when ping rejects', async function () {
        const context = fakeContext()
        await assert.rejects(gateNodeB(context, {
            dbName: 'node_b', host: '127.0.0.1', port: 3307,
            ping: async () => { throw new Error('ER_DBACCESS_DENIED_ERROR') },
        }), /node_b at 127\.0\.0\.1:3307.*ER_DBACCESS_DENIED_ERROR/)
        assert.strictEqual(context.skipped, false)
    })

    it('fails instead of skipping when ping times out', async function () {
        const context = fakeContext()
        await assert.rejects(gateNodeB(context, {
            dbName: 'node_b', host: '127.0.0.1', port: 3308,
            ping: () => new Promise(() => {}), timeoutMs: 10,
        }), /node_b at 127\.0\.0\.1:3308.*timed out after 10ms/)
        assert.strictEqual(context.skipped, false)
    })
})
