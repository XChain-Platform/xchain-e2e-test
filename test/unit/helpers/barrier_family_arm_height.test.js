'use strict'

/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 **********************************************************************
 * An armed family venue clones the standing ledger, so bootFamilyVenue arms it at
 * the rail's tip + 1 and never at genesis, which the indexer refuses below its tip.
 * The miner is held from that tip read until the venue has started, so the clone
 * cannot pass the arm height.
 ********************************************************************/

const assert = require('assert')
const Module = require('module')
const path = require('path')

const drivePath = require.resolve('../../attestMirror/helpers/barrierFamilyDrive')
const ARM_ENV = 'XC_MIRROR_ADMISSION_ACTIVATION'
const TIP = 244

describe('bootFamilyVenue arm height', function () {
    let origLoad, drive, state

    beforeEach(function () {
        state = { built: null, calls: [], startThrows: false, resumeThrows: false, stops: 0 }
        const miner = {
            pauseMining: async () => { state.calls.push('pause') },
            resumeMining: async () => {
                state.calls.push('resume')
                if (state.resumeThrows) throw new Error('resume refused')
            },
        }
        const rail = {
            globals: {
                regtestMinerConnector: miner,
                nodeConnector: { getBlockCount: async () => { state.calls.push('tip'); return TIP } },
            },
        }
        const venue = {
            label: 'stub', hubs: [], indexers: [{ index: 0 }],
            start: async () => {
                state.calls.push('start')
                if (state.startThrows) throw new Error('start failed')
                return true
            },
            stop: async () => { state.stops++ },
            statusOf: async () => { state.calls.push('level'); return { body: { indexerBlock: 10, decoderBlock: 10 } } },
        }
        // The drive's collaborators reach into sibling repos this unit does not need: stub them per request.
        const stubs = {
            '../../helpers/chainRail': { createRail: async () => rail, withRail: async () => {} },
            './mirrorDrillWaits': { untilOrClearDogeStall: async (fn) => fn(), venueTipProbe: () => async () => null },
            '../../../src/XChainIndexerConnector.js': function () {},
            './barrierFamilyFixture': {
                ARM_ENV,
                armValue: (h) => (h === null || h === undefined ? 'armed' : String(h)),
                crossingArmHeight: (tip) => tip + 1,
                legacyEraBlock: (h) => h - 1,
                buildFamilyVenue: (o) => { state.built = o; return { evidence: {}, venue } },
                stallSnapshot: () => ({}),
            },
            './barrierFamilyRows': {},
            '../../helpers/attestMirrorVenue': { resolveVenueBasePort: () => 0 },
            './attestMirrorVenue': { claimLegIsolation: () => ({ release: () => {} }), claimOfflineSuite: () => {}, PORT_WINDOW_SPAN: 1 },
        }
        origLoad = Module._load
        Module._load = function (request, parent, isMain) {
            if (parent && parent.filename === drivePath && Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
            return origLoad.apply(this, arguments)
        }
        delete require.cache[drivePath]
        drive = require(drivePath)
    })

    afterEach(function () {
        Module._load = origLoad
        delete require.cache[drivePath]
    })

    const boot = (extra) => drive.bootFamilyVenue(Object.assign({ repoRoot: path.resolve('.'), label: 'ab5' }, extra))
    // The calls in order, without the log's own tip reads beside the pause and the resume.
    const order = () => state.calls.filter((c, i) => !(c === 'tip' && ['pause', 'resume'].includes(state.calls[i - 1])))

    it('arms armed indexers at the tip + 1, never at genesis', async function () {
        const up = await boot({ armed: [0] })
        assert.strictEqual(up.armHeight, TIP + 1)
        assert.strictEqual(up.legacyBlock, TIP)
        assert.strictEqual(state.built.armHeight, TIP + 1)
    })

    it('gives armed hubs the same crossing height as the indexers', async function () {
        const up = await boot({ armed: [0, 1], armHubs: true })
        assert.strictEqual(up.armHeight, TIP + 1)
        assert.strictEqual(state.built.venue.hubExtraEnv[ARM_ENV], String(TIP + 1))
    })

    it('keeps a named height and refuses one beside armAtCrossing', async function () {
        assert.strictEqual((await boot({ armed: [0], armHeight: 7 })).armHeight, 7)
        await assert.rejects(boot({ armed: [0], armHeight: 7, armAtCrossing: true }), /armAtCrossing derives the height/)
    })

    it('keeps the genesis form for a replayed ledger and no height for an inert venue', async function () {
        assert.strictEqual((await boot({ armed: [0], venue: { replayChain: true } })).armHeight, null)
        assert.strictEqual(state.built.armHeight, null)
        assert.strictEqual((await boot({ armed: [] })).armHeight, null)
    })

    it('reads a second rail\'s crossing from that rail', async function () {
        const ltc = { globals: { nodeConnector: { getBlockCount: async () => 512 } } }
        assert.strictEqual(await drive.railCrossingArmHeight(ltc), 513)
    })

    it('pauses the miner before the tip read and resumes it once start returns, before levelling', async function () {
        await boot({ armed: [0] })
        assert.deepStrictEqual(order().slice(0, 5), ['pause', 'tip', 'start', 'resume', 'level'])
        assert.strictEqual(state.calls.filter((c) => c === 'resume').length, 1)
    })

    it('resumes the miner when start throws, and the start error is the one that surfaces', async function () {
        state.startThrows = true
        await assert.rejects(boot({ armed: [0] }), /start failed/)
        assert.deepStrictEqual(order(), ['pause', 'tip', 'start', 'resume'])
        assert.strictEqual(state.stops, 1)
    })

    it('keeps the start error when the resume after it also fails', async function () {
        state.startThrows = true
        state.resumeThrows = true
        await assert.rejects(boot({ armed: [0] }), /start failed/)
        assert.strictEqual(state.stops, 1)
    })

    it('tears the venue down when the resume after a good start fails', async function () {
        state.resumeThrows = true
        await assert.rejects(boot({ armed: [0] }), /resume refused/)
        assert.strictEqual(state.stops, 1)
    })

    it('never touches the miner for an inert venue or a named height', async function () {
        await boot({ armed: [] })
        await boot({ armed: [0], armHeight: 7 })
        assert.ok(!state.calls.includes('pause') && !state.calls.includes('resume'), JSON.stringify(state.calls))
    })

    it('holds a second rail\'s miner until released, and releases it once', async function () {
        const calls = []
        const ltc = {
            globals: {
                regtestMinerConnector: { pauseMining: async () => calls.push('pause'), resumeMining: async () => calls.push('resume') },
                nodeConnector: { getBlockCount: async () => 512 },
            },
        }
        const hold = await drive.holdMinerForCrossing(ltc, true, 'ltc')
        assert.deepStrictEqual(calls, ['pause'])
        await hold.release()
        await hold.releaseAfter(new Error('late'))
        assert.deepStrictEqual(calls, ['pause', 'resume'])
    })
})
