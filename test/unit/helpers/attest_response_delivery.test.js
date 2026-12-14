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
const fs = require('fs')
const path = require('path')

const {
    CONFIRMATION_BLOCKS,
    BIND_BLOCKS,
    responseDeliveryEra,
    expectedWireVersion,
    recordingBroadcastHook,
    parseResponseWire,
    assertChainWireAdmission,
    waitForResponseBroadcast,
    deliverResponse
} = require('../../federation/support/attest_response_delivery')

const RID = 'ab'.repeat(32)
const PUBKEYS = ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32)]
const BODY = '{"score":42,"meta":"multihub"}'

function wire(version, requestId) {
    const head = ['ATTEST', String(version), requestId, 'http_get', Buffer.from(BODY).toString('base64'), 'ok', '200']
    if (version === 7) head.push('1765000000', 'BTC:120')
    head.push(String(PUBKEYS.length))
    for (const pubkey of PUBKEYS) head.push(pubkey, 'cd'.repeat(64))
    return head.join('|')
}

// A stand-in for the hub's era predicate module, answering from fixed gate heights the way
// gate_registry.activeAt does: active when the request block is at or above the height.
function eraModule(heights) {
    const module = {
        isMirrorEraRequest: (network, block) => block >= heights.mirror &&
            !(heights.chain !== undefined && block >= heights.chain)
    }
    if (heights.chain !== undefined) module.isChainEraRequest = (network, block) => block >= heights.chain
    return module
}

function clock() {
    let tick = 0
    return () => tick++
}

// A chain-era mesh: the round finalizes, no hub writes a mirror row, and the leader hands the
// v7 wire to the publisher hook.
function chainEraVenue() {
    const mined = []
    const recorder = recordingBroadcastHook(async () => 'ef'.repeat(32))
    const waits = []
    return {
        mined,
        recorder,
        waits,
        hubs: [0, 1, 2].map(() => ({ db: { doQuery: async () => [] } })),
        mine: async (n) => {
            mined.push(n)
            if (mined.length === 1) await recorder.hook(wire(7, RID))
        },
        indexerDatabase: {
            getConnection: async () => { throw new Error('the chain era must not write a mirror row') },
            waitForAttestationResponse: async (params) => {
                waits.push(params)
                return { request_id: RID, tx_hash: 'ef'.repeat(32) }
            }
        }
    }
}

describe('attest response delivery', function () {
    describe('responseDeliveryEra', function () {
        it('reads the committed regtest chain-response height 0 as the chain era', function () {
            assert.strictEqual(responseDeliveryEra(eraModule({ mirror: 0, chain: 0 }), 'regtest', 412), 'chain')
        })

        it('reads a request below a pinned chain-response height as the mirror era', function () {
            assert.strictEqual(
                responseDeliveryEra(eraModule({ mirror: 0, chain: 9999999999 }), 'regtest', 412), 'mirror')
        })

        it('reads a request below both heights as the legacy era', function () {
            assert.strictEqual(responseDeliveryEra(eraModule({ mirror: 500, chain: 900 }), 'regtest', 412), 'legacy')
        })

        it('never answers chain for a hub release without the chain-response predicate', function () {
            assert.strictEqual(responseDeliveryEra(eraModule({ mirror: 0 }), 'regtest', 412), 'mirror')
        })

        it('refuses a request block that is not a height', function () {
            assert.throws(() => responseDeliveryEra(eraModule({ mirror: 0, chain: 0 }), 'regtest', null),
                /non-negative integer, got null/)
        })
    })

    it('expects v7 on chain, v1 in the legacy era and no wire on the mirror', function () {
        assert.strictEqual(expectedWireVersion('chain'), 7)
        assert.strictEqual(expectedWireVersion('legacy'), 1)
        assert.strictEqual(expectedWireVersion('mirror'), null)
    })

    describe('parseResponseWire', function () {
        it('reads the v7 effective time, admission map and every signer', function () {
            const parsed = parseResponseWire(wire(7, RID))
            assert.strictEqual(parsed.version, 7)
            assert.strictEqual(parsed.requestId, RID)
            assert.strictEqual(parsed.body, BODY)
            assert.strictEqual(parsed.effectiveTime, '1765000000')
            assert.strictEqual(parsed.admitBlocks, 'BTC:120')
            assert.deepStrictEqual(parsed.signatures.map((s) => s.pubkey), PUBKEYS)
        })

        it('reads a v1 wire with the signature count straight after meta', function () {
            const parsed = parseResponseWire(wire(1, RID))
            assert.strictEqual(parsed.version, 1)
            assert.strictEqual(parsed.effectiveTime, undefined)
            assert.strictEqual(parsed.signatures.length, 3)
        })

        it('refuses a wire whose signature count disagrees with its fields', function () {
            assert.throws(() => parseResponseWire(wire(7, RID) + '|ff'), /signature count 3 does not match 7/)
        })

        it('refuses a wire that is not an ATTEST response', function () {
            assert.throws(() => parseResponseWire('ATTEST|0|' + RID), /not an ATTEST v1 or v7 response/)
        })
    })

    describe('assertChainWireAdmission', function () {
        it('passes a v7 wire with a canonical effective time and an admission map', function () {
            assert.doesNotThrow(() => assertChainWireAdmission(parseResponseWire(wire(7, RID))))
            assert.doesNotThrow(() => assertChainWireAdmission({ effectiveTime: '0', admitBlocks: 'BTC:0,DOGE:7' }))
        })

        it('refuses an effective time that is not a canonical integer spelling', function () {
            for (const effectiveTime of ['01765000000', '1765000000.0', '-1', '', undefined])
                assert.throws(() => assertChainWireAdmission({ effectiveTime, admitBlocks: 'BTC:120' }),
                    /effective time is not a canonical integer/, JSON.stringify(effectiveTime))
        })

        it('refuses an empty or missing admission map', function () {
            for (const admitBlocks of ['', undefined])
                assert.throws(() => assertChainWireAdmission({ effectiveTime: '1765000000', admitBlocks }),
                    /empty admission map/)
        })

        it('refuses an admission map entry that is not COIN:height', function () {
            assert.throws(() => assertChainWireAdmission({ effectiveTime: '1765000000', admitBlocks: 'btc:120' }),
                /not COIN:height/)
        })
    })

    it('records each broadcast with the txid the hub is handed back', async function () {
        const recorder = recordingBroadcastHook(async (sent) => sent.length.toString(16).padStart(64, '0'))
        const result = await recorder.hook(wire(7, RID))
        assert.strictEqual(recorder.broadcasts.length, 1)
        assert.strictEqual(recorder.broadcasts[0].wire, wire(7, RID))
        assert.deepStrictEqual(result, { txid: recorder.broadcasts[0].txid })
    })

    it('records a sent transaction even when the confirmation wait after it throws', async function () {
        const recorder = recordingBroadcastHook(async (sent, onBroadcast) => {
            onBroadcast('ef'.repeat(32))
            throw new Error('transaction not confirmed in 60000ms')
        })
        await assert.rejects(recorder.hook(wire(7, RID)), /not confirmed/)
        assert.deepStrictEqual(recorder.broadcasts, [{ wire: wire(7, RID), txid: 'ef'.repeat(32) }])
    })

    it('names the missing broadcast when the leader never sends', async function () {
        const recorder = recordingBroadcastHook(async () => 'ef'.repeat(32))
        await recorder.hook(wire(7, 'cd'.repeat(32)))
        await assert.rejects(
            waitForResponseBroadcast({ recorder, requestId: RID, timeoutMs: 2, pollMs: 1, now: clock(), sleep: async () => {} }),
            /response broadcast for request ab.* \(1 broadcast\(s\) recorded\)/)
    })

    it('delivers a chain-era response on chain without waiting for hub mirror rows', async function () {
        const venue = chainEraVenue()
        const delivered = await deliverResponse(Object.assign({
            era: 'chain', requestId: RID.toUpperCase(), network: 'regtest',
            timeoutMs: 50, pollMs: 1, now: clock(), sleep: async () => {}
        }, venue))

        assert.deepStrictEqual(venue.mined, [CONFIRMATION_BLOCKS, BIND_BLOCKS])
        assert.strictEqual(delivered.era, 'chain')
        assert.strictEqual(delivered.wire.version, 7)
        assert.strictEqual(delivered.sent.txid, delivered.response.tx_hash)
        assert.deepStrictEqual(venue.waits, [{ requestId: RID.toUpperCase(), responseStatus: 'ok', status: 'valid' }])
    })

    // A mirror-era mesh: every hub holds the finalized row, and the indexer's newest block moves one
    // second per mined block, as the live regtest chain does.
    function mirrorEraVenue(effectiveTime, step) {
        const state = { index: 10, time: 1000, mined: [], inserted: [], waits: [] }
        const row = { request_id: RID, status: 'ok', effective_time: effectiveTime }
        return {
            state,
            hubs: [0, 1, 2].map(() => ({ db: { doQuery: async () => [row] } })),
            mine: async (n) => {
                state.mined.push(n)
                state.index += n
                state.time += n * (step === undefined ? 1 : step)
            },
            indexerDatabase: {
                getConnection: async () => ({
                    query: async (sql, params) => {
                        if (/FROM blocks/.test(sql)) return [{ block_index: state.index, block_time: state.time }]
                        state.inserted.push(params)
                        return {}
                    },
                    release: async () => {}
                }),
                waitForAttestationResponse: async (params, waitMs) => {
                    state.waits.push(waitMs)
                    return { request_id: RID, tx_hash: null }
                }
            }
        }
    }

    function mirrorOptions(venue, extra) {
        return Object.assign({
            era: 'mirror', requestId: RID, network: 'regtest', timeoutMs: 60000, pollMs: 1, now: clock(),
            sleep: async () => {}
        }, venue, extra)
    }

    it('mines on until the indexer tip reaches the mirrored row, one block at a time', async function () {
        // Six confirmation blocks and two bind blocks leave the tip at 1008, one second short of
        // the row; a fixed [6, 2] shape never binds it.
        const venue = mirrorEraVenue(1009)
        const delivered = await deliverResponse(mirrorOptions(venue))
        assert.deepStrictEqual(venue.state.mined, [CONFIRMATION_BLOCKS, 1, 1, 1])
        assert.ok(venue.state.time >= 1009)
        assert.strictEqual(delivered.response.tx_hash, null)
    })

    it('mines only the bind blocks when the tip is already past the mirrored row', async function () {
        const venue = mirrorEraVenue(900)
        await deliverResponse(mirrorOptions(venue))
        assert.deepStrictEqual(venue.state.mined, [CONFIRMATION_BLOCKS].concat(new Array(BIND_BLOCKS).fill(1)))
    })

    it('gives the response wait what is left of the budget after the mining', async function () {
        const venue = mirrorEraVenue(1009)
        await deliverResponse(mirrorOptions(venue, { timeoutMs: 180000 }))
        assert.strictEqual(venue.state.waits.length, 1)
        assert.ok(venue.state.waits[0] < 180000, 'the wait must not get the whole budget again: ' + venue.state.waits[0])
        assert.ok(venue.state.waits[0] > 15000, String(venue.state.waits[0]))
    })

    it('never gives the response wait less than 15 seconds', async function () {
        const venue = mirrorEraVenue(1009)
        let tick = 0
        await deliverResponse(mirrorOptions(venue, { timeoutMs: 20000, now: () => (tick += 2000) }))
        assert.deepStrictEqual(venue.state.waits, [15000])
    })

    it('fails naming the row time when the chain never reaches the mirrored row', async function () {
        const venue = mirrorEraVenue(5000, 0)
        await assert.rejects(deliverResponse(mirrorOptions(venue)), /effective_time 5000 not reached after \d+ blocks/)
        assert.deepStrictEqual(venue.state.waits, [])
    })

    it('keeps the mirror route mining toward the row rather than a fixed block count', function () {
        const source = fs.readFileSync(
            path.join(__dirname, '..', '..', 'federation', 'support', 'attest_response_delivery.js'), 'utf8'
        )
        const mirrorBranch = source.slice(source.indexOf("options.era === 'mirror'", source.indexOf('async function deliverResponse')))
        const beforeElse = mirrorBranch.slice(0, mirrorBranch.indexOf('} else {'))
        assert.match(beforeElse, /mineUntilRowBindable\(/)
        assert.match(beforeElse, /effectiveTime: delivered\.hubRows\[0\]\.effective_time/)
        assert.ok(!/options\.mine\(BIND_BLOCKS\)/.test(beforeElse), 'a fixed bind count leaves a row one second ahead unbound')
    })

    it('still delivers a mirror-era response through every hub row and the table seam', async function () {
        const venue = mirrorEraVenue(900)
        const delivered = await deliverResponse(mirrorOptions(venue))
        const inserted = venue.state.inserted
        assert.strictEqual(delivered.hubRows.length, 3)
        assert.strictEqual(inserted.length, 1)
        assert.strictEqual(delivered.response.tx_hash, null)
    })

    // A wall clock in milliseconds that moves only when the code under test sleeps.
    function sleepingClock(startMs) {
        const state = { ms: startMs }
        return { state, now: () => state.ms, sleep: async (ms) => { state.ms += ms } }
    }

    // A mirror-era mesh on a regtest chain that stamps each block with the wall second it is
    // mined in, so blocks mined in one second share a time, as the live bind blocks did. The row's
    // effective time is the leader's proposal second plus the forward margin, ahead of that clock.
    function wallClockMirrorVenue(effectiveTime, time) {
        const state = { index: 140, time: Math.floor(time.now() / 1000) - 10, mined: [], tipAtWait: null }
        const row = { request_id: RID, status: 'ok', effective_time: effectiveTime }
        return {
            state,
            now: time.now,
            sleep: time.sleep,
            hubs: [0, 1, 2].map(() => ({ db: { doQuery: async () => [row] } })),
            mine: async (n) => {
                state.mined.push(n)
                state.index += n
                state.time = Math.floor(time.now() / 1000)
            },
            indexerDatabase: {
                getConnection: async () => ({
                    query: async (sql) => (/FROM blocks/.test(sql)
                        ? [{ block_index: state.index, block_time: state.time }] : {}),
                    release: async () => {}
                }),
                waitForAttestationResponse: async () => {
                    state.tipAtWait = state.time
                    return { request_id: RID, tx_hash: null }
                }
            }
        }
    }

    // The drill passes no pollMs, so these run at the route's own pacing.
    function wallClockOptions(venue) {
        return Object.assign({ era: 'mirror', requestId: RID, network: 'regtest', timeoutMs: 180000 }, venue)
    }

    it('binds a row two seconds past the wall clock when the bind blocks share one second', async function () {
        const venue = wallClockMirrorVenue(1765000002, sleepingClock(1765000000400))
        await deliverResponse(wallClockOptions(venue))
        assert.ok(venue.state.tipAtWait >= 1765000002, 'tip ' + venue.state.tipAtWait + ' is below the row')
        assert.ok(venue.state.mined.length > 1 + BIND_BLOCKS, 'the fixed bind count would have left the row unbound')
    })

    it('binds a row several seconds past the wall clock at the drill\'s pacing', async function () {
        const venue = wallClockMirrorVenue(1765000008, sleepingClock(1765000000400))
        await deliverResponse(wallClockOptions(venue))
        assert.ok(venue.state.tipAtWait >= 1765000008, 'tip ' + venue.state.tipAtWait + ' is below the row')
    })

    it('fails fast, naming the row time, when the hubs skipped the regtest forward margin', async function () {
        const time = sleepingClock(1765000000400)
        const venue = wallClockMirrorVenue(1765000120, time)
        await assert.rejects(deliverResponse(wallClockOptions(venue)),
            /effective_time 1765000120 not reached after \d+ blocks: newest indexed block \d+ has block_time/)
        assert.strictEqual(venue.state.tipAtWait, null)
        assert.ok(time.state.ms - 1765000000400 < 60000, 'the miss should surface well inside the 180 s budget')
    })

    it('fails at the wait, naming the era, when the indexer never binds the broadcast', async function () {
        const venue = chainEraVenue()
        venue.indexerDatabase.waitForAttestationResponse = async () => null
        await assert.rejects(deliverResponse(Object.assign({
            era: 'chain', requestId: RID, network: 'regtest', timeoutMs: 50, pollMs: 1, now: clock(),
            sleep: async () => {}
        }, venue)), /the chain-era ok response for request ab.* never landed/)
    })

    it('refuses an era it has no route for', async function () {
        await assert.rejects(deliverResponse({ era: 'relay', mine: async () => {} }), /unknown era "relay"/)
    })
})
