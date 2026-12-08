// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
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

function loadSteps (venueStart, fixture) {
    const f = fixture || {}
    class Venue {
        constructor () { this.unavailable = 'fixture unavailable' }
        async start () { return venueStart }
        async stop () {}
        getPubkeys () { return f.runningPubkeys || [] }
    }
    return proxyquire('../../attestMirror/at2_dissemination_determinism.test/steps.test.js', {
        '../../helpers/attestMirrorVenue': { AttestMirrorVenue: Venue },
        '../helpers/mirrorDrillFixture': {
            provisionDrillIdentities: async () => f.staked || ({ identities: [], adopted: [] }),
            waitForVenueIndexersAtTip: async () => {},
            startAttestTestServer: async () => ({
                url: 'http://127.0.0.1:1', hubEnv: {}, close: async () => {},
            }),
            deployRequestContract: async () => ({ contractIndex: 1 }),
            readContractState: async () => ({}),
            mineWhile: async () => ({}),
        },
        '../helpers/mirrorDrillWaits': {
            APPLIED_FIELDS: [], STATE_HASH_FIELDS: [], until: async () => ({}),
            diffRows: () => [], diffStateHashes: () => [], rewardFingerprint: () => [],
            waitForMirrorRowEverywhere: async () => [], waitForAppliedEverywhere: async () => [],
            readAttestRewards: async () => [],
            findEmittedAttestRequest: async () => ({}), clearBeforeBroadcast: async () => {},
            attestRequestWatermark: async () => 0, settleOrReport: async () => {},
            widenArithmetic: () => ({ safeCap: 1 }), jsonSafe: String, feeLines: String,
            rawAttestRewards: async () => '',
        },
        '../../helpers/vmHelper': {},
        '../../../src/XChainIndexerConnector.js': class {},
    })
}

async function venueDownFails () {
    const steps = loadSteps(false)
    let skipped = false
    await assert.rejects(
        steps.bringUp(steps.newContext(), { skip: () => { skipped = true } }),
        /FAILED DRIVE.*fixture unavailable/)
    assert.strictEqual(skipped, false)
}

function zeroAssertionsFail () {
    const steps = loadSteps(true)
    assert.throws(() => steps.assertProofRan(steps.newContext()), /zero core proof assertions/)
}

async function widenedResponsibleSetSelectsOutside () {
    const steps = loadSteps(true)
    const responsible = ['hub-a', 'hub-b', 'hub-c', 'hub-d']
    let judged = null
    const ctx = steps.newContext()
    ctx.venue = {
        getPubkeys: () => responsible.concat('hub-e'),
        pickIndexerOutsideResponsibleSet: (keys) => {
            judged = keys
            return { index: 1, hubPubkey: 'hub-e', followsHub: 4 }
        },
    }
    const driven = {
        requestId: 'widened-request-1', signers: ['hub-a', 'hub-b', 'hub-c'],
        responsible, widen: 1,
    }
    const selected = await steps.chooseOutsideRequest(ctx, async () => driven)
    assert.strictEqual(selected.chosen, driven)
    assert.deepStrictEqual(judged, responsible)
}

async function allFollowedHubsInsideDrivesAnother () {
    const steps = loadSteps(true)
    const attempts = []
    const ctx = steps.newContext()
    ctx.venue = {
        getPubkeys: () => ['hub-a', 'hub-b', 'hub-c', 'hub-d', 'hub-e'],
        pickIndexerOutsideResponsibleSet: (keys) => {
            if (keys.includes('hub-e')) throw new Error('both followed hubs are inside')
            return { index: 1, hubPubkey: 'hub-e', followsHub: 4 }
        },
    }
    const drive = async (_ctx, attempt) => {
        attempts.push(attempt)
        return {
            requestId: 'widened-request-' + attempt,
            signers: ['hub-a', 'hub-b', 'hub-c'],
            responsible: attempt === 1
                ? ['hub-a', 'hub-b', 'hub-c', 'hub-e']
                : ['hub-a', 'hub-b', 'hub-c', 'hub-d'],
            widen: 1,
        }
    }
    const selected = await steps.chooseOutsideRequest(ctx, drive)
    assert.deepStrictEqual(attempts, [1, 2])
    assert.strictEqual(selected.chosen.requestId, 'widened-request-2')
}

async function unknownSignerFailsImmediately () {
    const steps = loadSteps(true)
    let attempts = 0
    const ctx = steps.newContext()
    ctx.venue = {
        getPubkeys: () => ['hub-a', 'hub-b', 'hub-c', 'hub-d', 'hub-e'],
        pickIndexerOutsideResponsibleSet: () => ({ index: 1 }),
    }
    const drive = async () => {
        attempts++
        return {
            requestId: 'foreign-signed-request', signers: ['hub-a', 'unknown-hub'],
            responsible: ['hub-a', 'hub-b', 'hub-c', 'hub-d'], widen: 1,
        }
    }
    await assert.rejects(steps.chooseOutsideRequest(ctx, drive), /unknown signer.*unknown-hub/)
    assert.strictEqual(attempts, 1)
}

describe('AT2 dissemination drive', function () {
    it('fails when the drill venue is unavailable instead of skipping', venueDownFails)
    it('fails a completed case that ran no core proof assertions', zeroAssertionsFail)
    it('uses a widened responsible set to choose an outside followed hub', widenedResponsibleSetSelectsOutside)
    it('drives another request when both followed hubs are responsible', allFollowedHubsInsideDrivesAnother)
    it('fails immediately when a widened row has an unknown signer', unknownSignerFailsImmediately)
})
