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
const crypto = require('crypto')
const keyProof = require('../../helpers/keyProof')

const VECTOR_SIGNATURE = '2ba151b683ee137e1cc6add5ee8f621862fb7eafa5fc5f74226c3c244093e1df' +
    'c25991f6dc666d8c7093dd452c176236f2e5fb59717e9df3d0cd9a9be94b7d08'

describe('keyProof helper', () => {
    it('appends the shared STAKE vector and verifies it against the spec message', () => {
        const source = 'bcrt1qtestsource0000000000000000000000000'
        const signingKey = keyProof.signingKeyFromSeed(Buffer.alloc(32, 0x01))
        const wire = keyProof.buildKeyClaimWire({
            action: 'STAKE',
            version: 1,
            network: 'regtest',
            coin: 'BTC',
            source,
            signingPubkey: signingKey.signingPubkey,
            signingPrivateKey: signingKey.privateKey,
            wireFields: ['1', signingKey.signingPubkey],
        })
        const signature = wire.split('|').at(-1)
        const message = 'XCHAIN-KEY-PROOF|1|regtest|BTC|' + source + '|STAKE|1'

        assert.strictEqual(signature, VECTOR_SIGNATURE)
        assert.strictEqual(wire, 'STAKE|1|1|' + signingKey.signingPubkey + '|' + VECTOR_SIGNATURE)
        assert.strictEqual(crypto.verify(null, Buffer.from(message, 'utf8'), signingKey.publicKey,
            Buffer.from(signature, 'hex')), true)
    })
})
