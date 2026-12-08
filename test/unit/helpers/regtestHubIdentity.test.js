'use strict'

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('assert')
const crypto = require('crypto')
const identity = require('../../helpers/regtestHubIdentity')
const { signingKeyFromSeed } = require('../../helpers/keyProof')

function signedRegistry(seed, descriptors = [{ ticker: 'BTC' }]) {
    const key = signingKeyFromSeed(seed)
    const generatedAt = '2026-12-08T00:00:00.000Z'
    const digest = crypto.createHash('sha256').update(JSON.stringify(descriptors)).digest('hex')
    const payload = 'XCHAIN_CHAIN_REGISTRY_V1|' + generatedAt + '|' + digest
    return {
        generatedAt,
        descriptors,
        signer_pubkey: key.signingPubkey,
        signature: crypto.sign(null, Buffer.from(payload), key.privateKey).toString('hex'),
    }
}

describe('regtestHubIdentity', () => {
    it('accepts a registry signature made by the dedicated DOGE federation key', () => {
        const body = signedRegistry(identity.DOGE_FEDERATION_HUB_SEED)
        assert.strictEqual(identity.verifyRegistryIdentity(
            body, identity.DOGE_FEDERATION_HUB_PUBKEY), true)
    })

    it('rejects a valid registry signature from another hub key', () => {
        const body = signedRegistry('05'.repeat(32))
        assert.strictEqual(identity.verifyRegistryIdentity(
            body, identity.DOGE_FEDERATION_HUB_PUBKEY), false)
    })

    it('requires one configured running hub to prove the key', async () => {
        const expected = identity.DOGE_FEDERATION_HUB_PUBKEY
        const responses = new Map([
            ['http://127.0.0.1:10000/api/v1/chain-registry', signedRegistry('05'.repeat(32))],
            ['http://127.0.0.1:10001/api/v1/chain-registry', signedRegistry(identity.DOGE_FEDERATION_HUB_SEED)],
        ])
        const result = await identity.assertRunningHubHoldsKey(expected, {
            urls: ['http://127.0.0.1:10000', 'http://127.0.0.1:10001'],
            get: async (url) => ({ data: responses.get(url) }),
        })
        assert.strictEqual(result.url, 'http://127.0.0.1:10001')
    })

    it('refuses when reachable hubs prove only other keys', async () => {
        await assert.rejects(() => identity.assertRunningHubHoldsKey(
            identity.DOGE_FEDERATION_HUB_PUBKEY, {
                urls: ['http://127.0.0.1:10000'],
                get: async () => ({ data: signedRegistry('05'.repeat(32)) }),
            }), /refusing to seat the DOGE federation validator/)
    })
})
