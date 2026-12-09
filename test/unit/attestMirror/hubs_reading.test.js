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
const proxyquire = require('proxyquire').noCallThru()

const {
    composeHubsReading,
    readHubsReading,
} = require('../../attestMirror/helpers/hubsReading')

const hubs = [
    { index: 2, apiUrl: 'http://hub-2.test' },
    { index: 7, apiUrl: 'http://hub-7.test' },
]

function dogeConfigRows() {
    return [
        { param_name: 'host', param_value: '127.0.0.1' },
        { param_name: 'port', param_value: '63434' },
    ]
}

function dogeConfigFixture() {
    const rpcHubs = [0, 1, 2].map((index) => ({
        index,
        dbName: 'hub-' + index,
        connector: { _call: async (request) => request.params.config && { status: 'success' } },
    }))
    const calls = []
    const queryVenueDb = async (venue, dbName, sql, params) => {
        calls.push({ dbName, sql, params })
        return dogeConfigRows()
    }
    const module = proxyquire('../../attestMirror/at5_batch_replay.test/hubs_reading.test.js', {
        '../helpers/mirrorDrillFixture': { queryVenueDb },
        '../helpers/mirrorDrillWaits': { jsonSafe: JSON.stringify },
    })
    return { module, calls, venue: { hubs: rpcHubs, network: 'regtest' } }
}

function registerComposeTests() {
    it('composes venue-ordered hubs with split markers and both health shapes', function () {
        const firstStats = { chainReconcileLandedWindows: 3, windowsPublished: 1 }
        const secondStats = { chainReconcileLandedWindows: 0 }
        const result = composeHubsReading(hubs, [
            { hub: '7', window_start: '200', status: 'landed', ignored: true },
            { hub: '2', window_start: '100', status: 'sent' },
            { hub: '7', window_start: 300, status: 4 },
        ], {
            2: { result: { attest_batch: firstStats } },
            7: { attest_batch: secondStats },
        })

        assert.deepStrictEqual(result, [
            {
                hub: 'hub-2',
                stats: firstStats,
                markers: [{ window_start: 100, status: 'sent' }],
            },
            {
                hub: 'hub-7',
                stats: secondStats,
                markers: [
                    { window_start: 200, status: 'landed' },
                    { window_start: 300, status: '4' },
                ],
            },
        ])
        assert.strictEqual(result[0].stats.chainReconcileLandedWindows, 3)
    })

    it('uses empty stats when attest_batch is absent', function () {
        const result = composeHubsReading(hubs, [], new Map([
            [2, { result: { healthy: true } }],
            [7, null],
        ]))

        assert.deepStrictEqual(result.map((entry) => entry.stats), [{}, {}])
    })
}

function registerReadTests() {
    it('posts health exactly once per hub and contains a thrown call', async function () {
        const calls = []
        const result = await readHubsReading(hubs, [
            { hub: 2, window_start: '100', status: 'landed' },
        ], {
            post: async (url, body) => {
                calls.push({ url, body })
                if (url === hubs[1].apiUrl) throw new Error('offline')
                return { data: { result: { attest_batch: { chainReconcileLandedWindows: 2 } } } }
            },
        })

        assert.deepStrictEqual(calls, [
            {
                url: hubs[0].apiUrl,
                body: { jsonrpc: '2.0', id: 1, method: 'health', params: {} },
            },
            {
                url: hubs[1].apiUrl,
                body: { jsonrpc: '2.0', id: 1, method: 'health', params: {} },
            },
        ])
        assert.deepStrictEqual(result, [
            {
                hub: 'hub-2',
                stats: { chainReconcileLandedWindows: 2 },
                markers: [{ window_start: 100, status: 'landed' }],
            },
            { hub: 'hub-7', stats: {}, markers: [] },
        ])
    })
}

function registerDogeConfigTests() {
    it('writes and verifies the node-local DOGE indexer config on every hub', async function () {
        const fixture = dogeConfigFixture()
        const rpcCalls = []
        for (const hub of fixture.venue.hubs) {
            const call = hub.connector._call
            hub.connector._call = async (request) => {
                rpcCalls.push({ hub: hub.index, request })
                return await call(request)
            }
        }

        await fixture.module.configureDogeReconcileIndexer(fixture.venue, {
            indexers: [{ apiUrl: 'http://127.0.0.1:63434' }],
        })

        assert.deepStrictEqual(rpcCalls.map((entry) => entry.hub), [0, 1, 2])
        assert.ok(rpcCalls.every((entry) => entry.request.method === 'updateconfig'))
        assert.deepStrictEqual(fixture.calls.map((entry) => entry.dbName), ['hub-0', 'hub-1', 'hub-2'])
    })
}

function registerNotLeaderTests() {
    const leaderRefusal = { error: 'Not the leader for seq 1 (leader: 127.0.0.1:63411)' }

    it('writes the node-local config to the database of a hub that refused as a non-leader', async function () {
        const fixture = dogeConfigFixture()
        fixture.venue.hubs[1].connector['_call'] = async () => leaderRefusal

        await fixture.module.configureDogeReconcileIndexer(fixture.venue, {
            indexers: [{ apiUrl: 'http://127.0.0.1:63434' }],
        })

        const writes = fixture.calls.filter((entry) => /^INSERT INTO configs/.test(entry.sql))
        assert.deepStrictEqual(writes.map((entry) => entry.dbName), ['hub-1', 'hub-1'])
        assert.deepStrictEqual(writes.map((entry) => entry.params), [
            ['dogecoin', 'regtest', 'xchain-indexer', 'host', '127.0.0.1'],
            ['dogecoin', 'regtest', 'xchain-indexer', 'port', '63434'],
        ])
    })

    it('does not write locally for any other refusal and reports the hub', async function () {
        const fixture = dogeConfigFixture()
        fixture.venue.hubs[0].connector['_call'] = async () => ({ error: 'bad config' })

        await assert.rejects(
            fixture.module.configureDogeReconcileIndexer(fixture.venue, {
                indexers: [{ apiUrl: 'http://127.0.0.1:63434' }],
            }),
            /hub\(s\) refused the attached DOGE indexer config.*bad config/)
        assert.strictEqual(fixture.calls.filter((entry) => /^INSERT/.test(entry.sql)).length, 0)
    })
}

describe('hubs reading', function () {
    registerComposeTests()
    registerReadTests()
    registerDogeConfigTests()
    registerNotLeaderTests()
})
