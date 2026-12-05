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

const crypto = require('crypto')

const PRIVATE_KEY_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const STAKE = 'STAKE' // stake-teardown-ok: this label signs payloads that callers register before broadcasting.

function safeField(value, name) {
    const text = String(value === undefined || value === null ? '' : value)
    if (!text || text.includes('|')) throw new Error(name + ' must be a non-empty field without pipes')
    return text
}

function seedBuffer(value) {
    if (typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex')
    if (ArrayBuffer.isView(value) && value.byteLength === 32)
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    return null
}

function privateKeyFromSeed(seed) {
    const raw = seedBuffer(seed)
    if (!raw) throw new Error('signing seed must be exactly 32 bytes or 64 hexadecimal characters')
    return crypto.createPrivateKey({
        key: Buffer.concat([PRIVATE_KEY_PREFIX, raw]),
        format: 'der',
        type: 'pkcs8',
    })
}

function normalizePrivateKey(value) {
    const seed = seedBuffer(value)
    if (seed) return privateKeyFromSeed(seed)
    if (value instanceof crypto.KeyObject && value.type === 'private') return value
    throw new Error('signing private key must be an Ed25519 private key or 32-byte seed')
}

function rawPublicKey(publicKey) {
    return crypto.createPublicKey(publicKey).export({ format: 'der', type: 'spki' })
        .subarray(-32).toString('hex')
}

function signingKeyFromSeed(seed) {
    const privateKey = privateKeyFromSeed(seed)
    return {
        privateKey,
        publicKey: crypto.createPublicKey(privateKey),
        signingPubkey: rawPublicKey(privateKey),
        signingSeed: Buffer.from(seedBuffer(seed)),
    }
}

function generateSigningKey() {
    return signingKeyFromSeed(crypto.randomBytes(32))
}

function keyProofMessage(fields) {
    const action = safeField(fields.action, 'action').toUpperCase()
    if (action !== 'STAKE' && action !== 'DELEGATE') throw new Error('action must be STAKE or DELEGATE')
    const version = safeField(fields.version, 'version')
    if (!/^(?:0|[1-9][0-9]*)$/.test(version)) throw new Error('version must be a decimal integer')
    const message = [
        'XCHAIN-KEY-PROOF', '1', safeField(fields.network, 'network'),
        safeField(fields.coin, 'coin'), safeField(fields.source, 'source'), action, version,
    ]
    const contractFields = fields.targetContractIndex !== undefined || fields.tick !== undefined
    if (contractFields) {
        message.push(safeField(fields.targetContractIndex, 'targetContractIndex'),
            safeField(fields.tick, 'tick'))
    }
    return message.join('|')
}

function signKeyProof(signingPrivateKey, fields, expectedPubkey) {
    const privateKey = normalizePrivateKey(signingPrivateKey)
    const actualPubkey = rawPublicKey(privateKey)
    if (actualPubkey !== String(expectedPubkey).toLowerCase())
        throw new Error('signing private key does not match SIGNING_PUBKEY')
    return crypto.sign(null, Buffer.from(keyProofMessage(fields), 'utf8'), privateKey).toString('hex')
}

function buildKeyClaimWire(options) {
    const action = safeField(options.action, 'action').toUpperCase()
    const version = safeField(options.version, 'version')
    const proof = signKeyProof(options.signingPrivateKey, {
        network: options.network === undefined ? global.NETWORK : options.network,
        coin: options.coin === undefined ? global.COIN_CODE : options.coin,
        source: options.source,
        action,
        version,
        targetContractIndex: options.targetContractIndex,
        tick: options.tick,
    }, options.signingPubkey)
    return [action, version].concat(options.wireFields, proof).join('|')
}

module.exports = {
    STAKE,
    buildKeyClaimWire,
    generateSigningKey,
    keyProofMessage,
    privateKeyFromSeed,
    rawPublicKey,
    signKeyProof,
    signingKeyFromSeed,
}
