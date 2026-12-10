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

const assert = require('assert')

const chainRail = require('../../../helpers/chainRail')

const MINER_URL_KEY = 'BTC_REGTEST_MINER_URL'

function buildRailGlobals() {
    const rail = {
        coin: 'bitcoin', network: 'regtest', code: 'BTC', host: '172.17.0.1',
        ports: { node: 3020, tracker: 3021, decoder: 3022, encoder: 3023, indexer: 3024, miner: 3025, explorer: 18080 },
        db: { host: '127.0.0.1', port: 13306, name: 'XChain_BTC_Regtest_Indexer', user: 'u', pass: 'p' },
    }
    return chainRail.createRailGlobals(rail, { user: 'u', pass: 'p' })
}

describe('chainRail: regtest miner host', function () {
    let saved

    beforeEach(function () {
        saved = process.env[MINER_URL_KEY]
        delete process.env[MINER_URL_KEY]
    })

    afterEach(function () {
        if (saved === undefined) delete process.env[MINER_URL_KEY]
        else process.env[MINER_URL_KEY] = saved
    })

    it('keeps the rail host when no miner override is set', function () {
        assert.ok(buildRailGlobals().regtestMinerConnector.url.includes('172.17.0.1:3025'))
    })

    it('routes the miner to <CODE>_REGTEST_MINER_URL while the other services keep the rail host', function () {
        process.env[MINER_URL_KEY] = 'xchain-node-bitcoin-regtest-xchain-regtest-miner'
        const globals = buildRailGlobals()
        assert.ok(globals.regtestMinerConnector.url.includes('xchain-node-bitcoin-regtest-xchain-regtest-miner:3025'))
        assert.ok(!globals.regtestMinerConnector.url.includes('172.17.0.1'))
    })
})
