'use strict'

/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 ********************************************************************/

const assert = require('assert')
const cryptoHelper = require('../../helpers/core/cryptoHelper')

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('cryptoHelper coin network names', function () {
    beforeEach(function () {
        global.wallets = {}
    })

    it('derives regtest addresses when the caller supplies BTC or LTC', async function () {
        const btc = await cryptoHelper.getNewAddress('btc-symbol', 'BTC', 'regtest', MNEMONIC, 'segwit')
        const ltc = await cryptoHelper.getNewAddress('ltc-symbol', 'LTC', 'regtest', MNEMONIC, 'segwit')

        assert.match(btc.address, /^bcrt1/)
        assert.match(ltc.address, /^rltc1/)
    })

    it('rejects unknown coins and networks instead of deriving a mainnet address', async function () {
        await assert.rejects(
            cryptoHelper.getNewAddress('unknown-coin', 'NOPE', 'regtest', MNEMONIC),
            /unsupported coin or network NOPE-regtest/)
        await assert.rejects(
            cryptoHelper.getNewAddress('unknown-network', 'bitcoin', 'bogus', MNEMONIC),
            /unsupported coin or network bitcoin-bogus/)
    })
})
