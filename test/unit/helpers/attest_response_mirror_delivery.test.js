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
    mirrorResponseToIndexer,
    readIndexerTip,
    mineUntilRowBindable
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

// A regtest chain that moves one second per mined block and an indexer that
// applies a block only after a poll, as the live pair does.
function simulatedChain(options) {
    const state = {
        index: 10,
        time: options.startTime,
        indexed: { blockIndex: 10, blockTime: options.startTime },
        clock: 0,
        mineCalls: []
    }
    return {
        state,
        mineBlocks: async (count) => {
            state.mineCalls.push(count)
            for (let i = 0; i < count; i++) { state.index++; state.time += options.step === undefined ? 1 : options.step }
        },
        readTip: async () => ({ ...state.indexed }),
        sleep: async () => { state.clock += 1000; state.indexed = { blockIndex: state.index, blockTime: state.time } },
        now: () => state.clock
    }
}

describe('mine until a mirrored row can bind', function () {
    it('mines past a row whose effective_time is one second beyond the tip', async function () {
        const chain = simulatedChain({ startTime: 1000 })
        const result = await mineUntilRowBindable({
            effectiveTime: 1002, minBlocks: 1, ...chain, timeoutMs: 60000, pollMs: 1000
        })
        assert.strictEqual(result.blocksMined, 2)
        assert.strictEqual(result.blockTime, 1002)
        assert.deepStrictEqual(chain.state.mineCalls, [1, 1])
    })

    it('binds a row that the fixed two-block shape left unbound', async function () {
        // The pre-fix shape: two blocks, then wait. The tip ends at 1002 and a row
        // stamped 1003 is still unbound, so only the new loop can satisfy it.
        const fixed = simulatedChain({ startTime: 1000 })
        await fixed.mineBlocks(2)
        assert.ok(fixed.state.time < 1003)

        const chain = simulatedChain({ startTime: 1000 })
        const result = await mineUntilRowBindable({
            effectiveTime: 1003, minBlocks: 2, ...chain, timeoutMs: 60000, pollMs: 1000
        })
        assert.ok(result.blockTime >= 1003)
        assert.strictEqual(result.blocksMined, 3)
    })

    it('still mines the minimum when the tip is already past the row', async function () {
        const chain = simulatedChain({ startTime: 1000 })
        const result = await mineUntilRowBindable({
            effectiveTime: 900, minBlocks: 2, ...chain, timeoutMs: 60000, pollMs: 1000
        })
        assert.strictEqual(result.blocksMined, 2)
    })

    it('does not judge the time before the indexer applies the mined block', async function () {
        const chain = simulatedChain({ startTime: 1000 })
        let reads = 0
        const lagging = async () => {
            reads++
            return reads <= 3 ? { blockIndex: 10, blockTime: 1000 } : chain.readTip()
        }
        const result = await mineUntilRowBindable({
            effectiveTime: 1001, minBlocks: 1, ...chain, readTip: lagging, timeoutMs: 60000, pollMs: 1000
        })
        assert.strictEqual(result.blocksMined, 1)
        assert.strictEqual(result.blockTime, 1001)
    })

    it('gives up after maxBlocks when block time never reaches the row', async function () {
        const chain = simulatedChain({ startTime: 1000, step: 0 })
        await assert.rejects(
            mineUntilRowBindable({
                effectiveTime: 1005, minBlocks: 1, maxBlocks: 4, ...chain, timeoutMs: 600000, pollMs: 1000
            }),
            /effective_time 1005 not reached after 4 blocks: newest indexed block 14 has block_time 1000/
        )
    })

    it('gives up at the time budget', async function () {
        const chain = simulatedChain({ startTime: 1000, step: 0 })
        await assert.rejects(
            mineUntilRowBindable({
                effectiveTime: 1005, minBlocks: 1, maxBlocks: 100, ...chain, timeoutMs: 3000, pollMs: 1000
            }),
            /not reached after \d+ blocks/
        )
        assert.ok(chain.state.mineCalls.length < 100)
    })

    it('rejects a row without a numeric effective_time', async function () {
        const chain = simulatedChain({ startTime: 1000 })
        await assert.rejects(
            mineUntilRowBindable({ effectiveTime: undefined, ...chain }),
            /effective_time is not a number/
        )
    })

    it('reads the newest indexed block and releases the connection', async function () {
        let released = false
        let sql = null
        const indexerDatabase = {
            getConnection: async () => ({
                query: async (text) => { sql = text; return [{ block_index: '77', block_time: '1797009267' }] },
                release: async () => { released = true }
            })
        }
        assert.deepStrictEqual(await readIndexerTip(indexerDatabase), { blockIndex: 77, blockTime: 1797009267 })
        assert.match(sql, /FROM blocks ORDER BY block_index DESC LIMIT 1/)
        assert.strictEqual(released, true)
    })
})
