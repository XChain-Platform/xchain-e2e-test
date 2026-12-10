// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const {
    FALLBACK_PROVIDER, venueProviders, needsHttpFixture, resolveChainOnlyIds,
} = require('../../attestMirror/helpers/at5ChainOnlySource')

const CASE = path.join(__dirname, '..', '..', 'attestMirror', 'at5_batch_replay.test', 'chain_only_replay.test.js')

describe('AT5 chain-only replay request source', function () {
    it('lands its own http_get window when the response window exposed no ids', async function () {
        let landed = 0
        const result = await resolveChainOnlyIds({ responseWindow: null }, async () => {
            landed++
            return { ids: ['own-1', 'own-2'] }
        })

        assert.strictEqual(landed, 1)
        assert.deepStrictEqual(result, { source: FALLBACK_PROVIDER, ids: ['own-1', 'own-2'] })
    })

    it('uses the response window ids as an optional extra without landing a second window', async function () {
        const ctx = { responseWindow: { ids: ['w-1', 'w-2'] } }

        const result = await resolveChainOnlyIds(ctx, async () => { throw new Error('must not land') })

        assert.deepStrictEqual(result, { source: 'response-window', ids: ['w-1', 'w-2'] })
    })

    it('treats an empty id list as absent and fails when its own window carries none', async function () {
        const ctx = { responseWindow: { ids: [] } }

        await assert.rejects(resolveChainOnlyIds(ctx, async () => ({ ids: [] })), /got no request ids/)
    })

    it('has no LLM requirement: the case no longer asserts on the response window', function () {
        const source = fs.readFileSync(CASE, 'utf8')
        assert.doesNotMatch(source, /did not expose request ids/)
        assert.match(source, /resolveChainOnlyIds\(/)
    })

    it('stakes the venue for http_get and starts its fixture only when the replay is on', function () {
        assert.deepStrictEqual(venueProviders('llm', false), ['llm'])
        assert.deepStrictEqual(venueProviders('llm', true), ['llm', 'http_get'])
        assert.deepStrictEqual(venueProviders('http_get', true), ['http_get'])
        assert.strictEqual(needsHttpFixture('llm', false), false)
        assert.strictEqual(needsHttpFixture('llm', true), true)
        assert.strictEqual(needsHttpFixture('http_get', false), true)
    })
})
