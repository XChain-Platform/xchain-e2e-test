'use strict'

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

const assert = require('assert')

const {
    REGTEST_RESPONSE_MIRROR_CONFIG,
    RESPONSE_COLUMNS,
    waitForHubResponseRows,
    mirrorResponseToIndexer
} = require('../../federation/support/attest_response_mirror_delivery')

function responseRow(id, requestId) {
    return {
        id,
        network: 'regtest',
        request_id: requestId,
        request_action_index: 12,
        request_block_index: 34,
        provider_id: 'http_get',
        status: 'ok',
        response_payload: '{"ok":true}',
        response_hash: 'a'.repeat(64),
        meta: '200',
        effective_time: 1234,
        admit_block_btc: 35,
        signer_pubkeys: '["one","two","three"]',
        signatures: '[]',
        widen: 0,
        batch_action_index: null,
        finalized_at: 1235
    }
}

describe('attest response mirror delivery', function () {
    it('shortens the signed response margin for a mined regtest callback', function () {
        assert.deepStrictEqual(REGTEST_RESPONSE_MIRROR_CONFIG, {
            ATTEST_RESPONSE_FORWARD_S_OVERRIDE: 2
        })
    })

    it('waits until every hub holds the finalized response row', async function () {
        const requestId = 'B'.repeat(64)
        const calls = [0, 0]
        const hubs = [0, 1].map((hubIndex) => ({
            db: {
                doQuery: async (sql, params) => {
                    calls[hubIndex]++
                    assert.match(sql, /FROM attestation_responses/)
                    assert.deepStrictEqual(params, ['regtest', requestId.toLowerCase()])
                    return calls[hubIndex] === 1 && hubIndex === 1
                        ? []
                        : [responseRow(hubIndex + 1, requestId.toLowerCase())]
                }
            }
        }))
        let sleeps = 0

        const rows = await waitForHubResponseRows({
            hubs,
            requestId,
            timeoutMs: 100,
            pollMs: 1,
            now: (() => { let tick = 0; return () => tick++ })(),
            sleep: async () => { sleeps++ }
        })

        assert.strictEqual(rows.length, 2)
        assert.strictEqual(rows[0].request_id, requestId.toLowerCase())
        assert.strictEqual(sleeps, 1)
    })

    it('reports which hubs never received the response', async function () {
        const hubs = [
            { db: { doQuery: async () => [responseRow(1, 'c'.repeat(64))] } },
            { db: { doQuery: async () => [] } }
        ]

        await assert.rejects(
            waitForHubResponseRows({
                hubs,
                requestId: 'c'.repeat(64),
                timeoutMs: 2,
                pollMs: 1,
                now: (() => { let tick = 0; return () => tick++ })(),
                sleep: async () => {}
            }),
            /hub response rows 1,0/
        )
    })

    it('copies the hub row without its stream id using the product upsert rule', async function () {
        const row = responseRow(91, 'd'.repeat(64))
        const seen = []
        let released = false
        const indexerDatabase = {
            getConnection: async () => ({
                query: async (sql, params) => { seen.push({ sql, params }); return { affectedRows: 1 } },
                release: async () => { released = true }
            })
        }

        await mirrorResponseToIndexer(indexerDatabase, row)

        assert.strictEqual(seen.length, 1)
        assert.match(seen[0].sql, /^INSERT INTO attestation_responses/)
        assert.match(seen[0].sql, /ON DUPLICATE KEY UPDATE batch_action_index = VALUES\(batch_action_index\)$/)
        assert.ok(!seen[0].sql.includes('`id`'))
        assert.deepStrictEqual(seen[0].params, RESPONSE_COLUMNS.map((column) => row[column]))
        assert.strictEqual(released, true)
    })
})
