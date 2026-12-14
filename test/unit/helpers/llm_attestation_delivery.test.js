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
const EventEmitter = require('events')
const fs = require('fs')
const path = require('path')

const {
    CONFIRMATION_BLOCKS,
    BIND_BLOCKS,
    deliverResponse,
    deliverRequestResponse,
    recordFinalizedStatuses
} = require('../../federation/support/attest_response_delivery')
const { countHubResponseRows } = require('../../federation/support/attest_response_mirror_delivery')

const RID = 'ab'.repeat(32)
const FEDERATION_DIR = path.join(__dirname, '..', '..', 'federation')

function clock() {
    let tick = 0
    return () => tick++
}

function federationSource(...parts) {
    return fs.readFileSync(path.join(FEDERATION_DIR, ...parts), 'utf8')
}

// A mirror-era mesh whose indexer tip moves one second per mined block.
function mirrorVenue(effectiveTime) {
    const state = { index: 10, time: 1000, mined: [] }
    return {
        state,
        hubs: [0, 1, 2].map(() => ({
            db: { doQuery: async () => [{ request_id: RID, status: 'ok', effective_time: effectiveTime }] }
        })),
        mine: async (n) => {
            state.mined.push(n)
            state.index += n
            state.time += n
        },
        indexerDatabase: {
            getConnection: async () => ({
                query: async (sql) => /FROM blocks/.test(sql)
                    ? [{ block_index: state.index, block_time: state.time }] : {},
                release: async () => {}
            }),
            waitForAttestationResponse: async () => ({ request_id: RID, tx_hash: null })
        }
    }
}

function mirrorEraModule() {
    return { isChainEraRequest: () => false, isMirrorEraRequest: () => true }
}

describe('llm attestation delivery', function () {
    describe('confirmationBlocks', function () {
        it('mines no confirmation blocks when the drill already mined past the depth', async function () {
            const venue = mirrorVenue(1003)
            await deliverResponse(Object.assign({
                era: 'mirror', requestId: RID, network: 'regtest', timeoutMs: 60000, pollMs: 1,
                now: clock(), sleep: async () => {}, confirmationBlocks: 0
            }, venue))
            assert.ok(!venue.state.mined.includes(CONFIRMATION_BLOCKS), 'no six-block confirmation mine')
            assert.deepStrictEqual(venue.state.mined, [1, 1, 1])
            assert.ok(venue.state.time >= 1003, 'the tip reached the mirrored row')
        })

        it('still mines the confirmation depth first when the option is absent', async function () {
            const venue = mirrorVenue(900)
            await deliverResponse(Object.assign({
                era: 'mirror', requestId: RID, network: 'regtest', timeoutMs: 60000, pollMs: 1,
                now: clock(), sleep: async () => {}
            }, venue))
            assert.deepStrictEqual(venue.state.mined, [CONFIRMATION_BLOCKS].concat(new Array(BIND_BLOCKS).fill(1)))
        })
    })

    describe('deliverRequestResponse', function () {
        it('takes the route the hub era predicate names for the request block and reads the request id off the row', async function () {
            const venue = mirrorVenue(1000)
            const asked = []
            const eraModule = {
                isChainEraRequest: (network, block) => { asked.push(['chain', network, block]); return false },
                isMirrorEraRequest: (network, block) => { asked.push(['mirror', network, block]); return true }
            }
            const delivered = await deliverRequestResponse(Object.assign({
                eraModule, request: { request_id: RID, block_index: 207 }, network: 'regtest',
                timeoutMs: 60000, pollMs: 1, now: clock(), sleep: async () => {}
            }, venue))
            assert.strictEqual(delivered.era, 'mirror')
            assert.deepStrictEqual(asked, [['chain', 'regtest', 207], ['mirror', 'regtest', 207]])
            assert.strictEqual(delivered.response.tx_hash, null)
        })

        it('refuses a request row with no block to key the era on', async function () {
            await assert.rejects(deliverRequestResponse({
                eraModule: mirrorEraModule(), request: { request_id: RID }, network: 'regtest', mine: async () => {}
            }), /request block must be a non-negative integer/)
        })
    })

    describe('recordFinalizedStatuses', function () {
        function hubs(count) {
            return Array.from({ length: count }, () => ({ attestationConsensus: new EventEmitter() }))
        }

        it('counts a finalized status per request across every hub, request ids case-folded', function () {
            const mesh = hubs(3)
            const recorder = recordFinalizedStatuses(mesh)
            mesh[0].attestationConsensus.emit('request:finalized', { requestId: RID.toUpperCase(), status: 'provider_error' })
            mesh[2].attestationConsensus.emit('request:finalized', { requestId: RID, status: 'provider_error' })
            mesh[1].attestationConsensus.emit('request:finalized', { requestId: RID, status: 'ok' })
            mesh[1].attestationConsensus.emit('request:finalized', { requestId: 'cd'.repeat(32), status: 'provider_error' })
            assert.strictEqual(recorder.count(RID, 'provider_error'), 2)
            assert.strictEqual(recorder.count(RID, 'ok'), 1)
            assert.strictEqual(recorder.count(RID, 'no_quorum'), 0)
        })

        it('reads an event with no status as ok', function () {
            const mesh = hubs(1)
            const recorder = recordFinalizedStatuses(mesh)
            mesh[0].attestationConsensus.emit('request:finalized', { requestId: RID })
            assert.strictEqual(recorder.count(RID, 'ok'), 1)
        })

        it('waits for a round that finalizes later and returns its count', async function () {
            const mesh = hubs(2)
            const recorder = recordFinalizedStatuses(mesh)
            let polls = 0
            const found = await recorder.waitFor({
                requestId: RID, status: 'no_quorum', timeoutMs: 1000, pollMs: 1, now: clock(),
                sleep: async () => {
                    if (++polls === 2) mesh[1].attestationConsensus.emit('request:finalized', { requestId: RID, status: 'no_quorum' })
                }
            })
            assert.strictEqual(found, 1)
        })

        it('names what it did see when the round never finalizes', async function () {
            const mesh = hubs(1)
            const recorder = recordFinalizedStatuses(mesh)
            mesh[0].attestationConsensus.emit('request:finalized', { requestId: RID, status: 'ok' })
            await assert.rejects(recorder.waitFor({
                requestId: RID, status: 'provider_error', timeoutMs: 5, pollMs: 1, now: clock(), sleep: async () => {}
            }), /no hub finalized a provider_error round for request ab.*\(saw ok\)/)
        })

        it('reports the most finalizations of one status any single hub made for the request', function () {
            const mesh = hubs(3)
            const recorder = recordFinalizedStatuses(mesh)
            assert.strictEqual(recorder.maxPerHub(RID, 'provider_error'), 0)
            for (const hub of mesh)
                hub.attestationConsensus.emit('request:finalized', { requestId: RID, status: 'provider_error' })
            assert.strictEqual(recorder.count(RID, 'provider_error'), 3)
            assert.strictEqual(recorder.maxPerHub(RID, 'provider_error'), 1)
            mesh[1].attestationConsensus.emit('request:finalized', { requestId: RID, status: 'provider_error' })
            assert.strictEqual(recorder.maxPerHub(RID, 'provider_error'), 2)
            assert.strictEqual(recorder.maxPerHub(RID, 'no_quorum'), 0)
        })

        it('detaches its listeners when stopped', function () {
            const mesh = hubs(3)
            const recorder = recordFinalizedStatuses(mesh)
            assert.ok(mesh.every((hub) => hub.attestationConsensus.listenerCount('request:finalized') === 1))
            recorder.stop()
            assert.ok(mesh.every((hub) => hub.attestationConsensus.listenerCount('request:finalized') === 0))
        })
    })

    describe('countHubResponseRows', function () {
        it('sums the ok rows every hub holds for the request, asking by lower-case id', async function () {
            const asked = []
            const hub = (n) => ({ db: { doQuery: async (sql, params) => { asked.push(params); return [{ n }] } } })
            const total = await countHubResponseRows({
                hubs: [hub(1), hub(0), hub(2)], network: 'regtest', requestId: RID.toUpperCase()
            })
            assert.strictEqual(total, 3)
            assert.deepStrictEqual(asked, [['regtest', RID], ['regtest', RID], ['regtest', RID]])
        })

        it('counts nothing for a hub that returns no row', async function () {
            const total = await countHubResponseRows({
                hubs: [{ db: { doQuery: async () => [] } }], network: 'regtest', requestId: RID
            })
            assert.strictEqual(total, 0)
        })
    })

    describe('the three LLM drills', function () {
        const SINGLE = ['llm_attestation.test.js', 'multi_hub_llm_attestation.test.js']
        const ALL = SINGLE.concat(['multi_hub_llm_outage.test.js'])

        it('start every in-process hub with the forward override so a mirror row is reachable', function () {
            for (const name of ALL)
                assert.match(federationSource(name), /extraP2pConfig: (REGTEST_RESPONSE_MIRROR_CONFIG|Object\.assign\(\{\}, REGTEST_RESPONSE_MIRROR_CONFIG)/,
                    name + ' must not start hubs without the forward override')
        })

        it('wire the hubs through the recording hook, not a bare broadcast', function () {
            for (const name of ALL) {
                const source = federationSource(name)
                assert.match(source, /recordingBroadcastHook\(\(wirePayload, onBroadcast\)/, name)
                assert.match(source, /setBroadcastHook\(publisher\.hook\)/, name)
            }
        })

        it('never wait for an ok response row without the era-aware delivery', function () {
            for (const name of SINGLE) {
                const source = federationSource(name)
                assert.match(source, /deliverRequestResponse\(/, name)
                assert.doesNotMatch(source, /waitForAttestationResponse\(\{[^}]*responseStatus: 'ok'/s, name)
                assert.doesNotMatch(source, /generateBlocks\(6\)/, name + ' must leave the confirmation mining to the delivery')
            }
            const outage = federationSource('multi_hub_llm_outage.test.js')
            assert.doesNotMatch(outage, /waitForAttestationResponse\(\{[^}]*responseStatus: 'ok'/s)
            assert.strictEqual((outage.match(/deliverOkRound\(/g) || []).length, 3)
        })

        it('observe retryable rounds on the hubs, never as an indexer row', function () {
            const outage = federationSource('multi_hub_llm_outage.test.js')
            assert.doesNotMatch(outage, /waitForAttestationResponse\(\{[^}]*responseStatus: '(provider_error|no_quorum)'/s)
            assert.strictEqual((outage.match(/finalized\.waitFor\(/g) || []).length, 4)
            assert.match(outage, /finalized\.maxPerHub\(rid, 'provider_error'\), 1/)
            assert.match(outage, /finalized\.maxPerHub\(rid, 'no_quorum'\), 1/)
            assert.match(outage, /finalized = recordFinalizedStatuses\(mvh\.hubs\)/)
            assert.match(outage, /finalized\.stop\(\)/)
        })

        it('count mirror rows beside on-chain rows in every absence check on an ok round', function () {
            const outage = federationSource('multi_hub_llm_outage.test.js')
            assert.doesNotMatch(outage, /countV1Rows\(rid, 'ok'/)
            assert.match(outage, /countOkRounds\(\{ requestId: rid, hubs: mvh\.hubs \}\)/)
            assert.match(outage, /countMirroredRounds\(\{ requestId: rid, hubs: survivors \}\)/)
        })
    })
})
