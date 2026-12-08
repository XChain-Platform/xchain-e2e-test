'use strict'

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto')
const axios = require('axios')
const { signingKeyFromSeed } = require('./keyProof')

const DOGE_FEDERATION_HUB_SEED = '04'.repeat(32)
const DOGE_FEDERATION_HUB_PUBKEY =
    signingKeyFromSeed(DOGE_FEDERATION_HUB_SEED).signingPubkey
const PUBLIC_KEY_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function registryPayload(body) {
    if (!body || typeof body.generatedAt !== 'string' || !Array.isArray(body.descriptors)) return null
    const digest = crypto.createHash('sha256')
        .update(JSON.stringify(body.descriptors)).digest('hex')
    return Buffer.from('XCHAIN_CHAIN_REGISTRY_V1|' + body.generatedAt + '|' + digest)
}

function verifyRegistryIdentity(body, expectedPubkey) {
    const expected = String(expectedPubkey || '').toLowerCase()
    const actual = String(body && body.signer_pubkey || '').toLowerCase()
    const signature = String(body && body.signature || '')
    const payload = registryPayload(body)
    if (!/^[0-9a-f]{64}$/.test(expected) || actual !== expected ||
        !/^[0-9a-fA-F]{128}$/.test(signature) || !payload) return false
    try {
        const publicKey = crypto.createPublicKey({
            key: Buffer.concat([PUBLIC_KEY_PREFIX, Buffer.from(actual, 'hex')]),
            format: 'der', type: 'spki',
        })
        return crypto.verify(null, payload, publicKey, Buffer.from(signature, 'hex'))
    } catch (error) {
        return false
    }
}

function configuredHubUrls() {
    const XChainHubConnector = require('../../src/XChainHubConnector')
    return XChainHubConnector.parseEndpoints()
}

async function assertRunningHubHoldsKey(expectedPubkey, options = {}) {
    const urls = options.urls || configuredHubUrls()
    const get = options.get || axios.get
    const failures = []
    for (const base of urls) {
        const url = String(base).replace(/\/$/, '') + '/api/v1/chain-registry'
        try {
            const response = await get(url, { timeout: 5000 })
            if (verifyRegistryIdentity(response && response.data, expectedPubkey)) return { url: base }
            failures.push(String(base) + ' proved another or invalid signing key')
        } catch (error) {
            failures.push(String(base) + ' did not answer the signed registry read')
        }
    }
    throw new Error('refusing to seat the DOGE federation validator: no running configured hub ' +
        'proved the dedicated regtest key' + (failures.length ? ' (' + failures.join('; ') + ')' : ''))
}

module.exports = {
    DOGE_FEDERATION_HUB_PUBKEY,
    DOGE_FEDERATION_HUB_SEED,
    assertRunningHubHoldsKey,
    verifyRegistryIdentity,
}
