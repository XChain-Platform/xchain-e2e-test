// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const Module = require('module')
const path = require('path')
const nodeTest = require('node:test')
const yaml = require('js-yaml')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it

const ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const DRIVER = path.join(ROOT, 'bin', 'attest-mirror-stack-driver.sh')
const HUB = process.env.E2E_HUB_SIBLING || path.resolve(ROOT, '..', 'xchain-hub')
const FIXTURES = path.join(__dirname, 'fixtures', 'hub_v1.0.0')
const hubIdentity = require('../../../helpers/regtestHubIdentity')
const EXPECTED_PUBKEY = hubIdentity.DOGE_FEDERATION_HUB_PUBKEY
const HUB_VERSIONS = ['v1.0.0', 'develop']

function dogeOverrideBody () {
    const source = fs.readFileSync(DRIVER, 'utf8')
    const start = source.indexOf('configure_doge_federation_hub() {')
    const end = source.indexOf('\n}', start)
    assert.notStrictEqual(start, -1, 'DOGE hub override function is missing')
    return source.slice(start, end)
}

// The override file the driver prints, line for line, as compose reads it.
function dogeOverrideYaml () {
    const lines = [...dogeOverrideBody().matchAll(/^\s*'([^']*)'/gm)].map((match) => match[1])
    return lines.join('\n') + '\n'
}

function dogeOverrideEnv () {
    return yaml.load(dogeOverrideYaml()).services.hub.environment
}

// v1.0.0 is vendored under fixtures/ because CI siblings carry no tags or
// history; develop is the sibling's working tree.
function hubSource (version, relativePath) {
    const file = version === 'develop'
        ? path.join(HUB, relativePath)
        : path.join(FIXTURES, path.basename(relativePath) + '.txt')
    assert.ok(fs.existsSync(file), version + ' hub source is unavailable')
    return fs.readFileSync(file, 'utf8')
}

function loadHubModule (version, relativePath) {
    const filename = path.join(HUB, relativePath)
    const loaded = new Module(filename, module)
    loaded.filename = filename
    loaded.paths = Module._nodeModulePaths(path.dirname(filename))
    loaded._compile(hubSource(version, relativePath), filename)
    return loaded.exports
}

// Copy of the p2pConfig gate in xchain-hub src/api.js (the P2P_VALIDATOR_ADDR
// ternary, v1.0.0 and develop alike); keep in step with that source.
function resolveP2pConfig (env, resolveSecretEnv) {
    const validatorAddr = env.P2P_VALIDATOR_ADDR || ''
    if (!validatorAddr) return null
    return {
        HUB_NETWORK: (env.HUB_NETWORK || '').toLowerCase(),
        ORACLE_EPOCH_START: parseInt(env.ORACLE_EPOCH_START),
        P2P_VALIDATOR_ADDR: validatorAddr,
        SIGNING_PRIVKEY_HEX: resolveSecretEnv('SIGNING_PRIVKEY_HEX', env) || '',
    }
}

async function loadIdentity (version, env) {
    const Lifecycle = loadHubModule(version, 'src/hub/lifecycle.js')
    const ValidatorIdentity = loadHubModule(version, 'src/validators/identity.js')
    const { resolveSecretEnv } = loadHubModule(version, 'src/secret_env.js')
    class PeerManager {
        setIdentity (identity) { this.identity = identity }
        async start () {}
    }
    class Hub extends Lifecycle {
        static modules = { PeerManager, ValidatorIdentity }
        constructor () {
            super()
            this.p2pConfig = resolveP2pConfig(env, resolveSecretEnv)
        }
        async loadValidatorPubkeys () { this.peerManager.validatorPubkeys = new Map() }
        async refreshTransportSignerSet () {}
    }
    const hub = new Hub()
    await hub.startP2P()
    if (hub._transportSetTimer) clearInterval(hub._transportSetTimer)
    return hub.identity
}

function signedRegistry (identity) {
    const generatedAt = '2026-12-08T00:00:00.000Z'
    const descriptors = [{ ticker: 'DOGE' }]
    const digest = crypto.createHash('sha256').update(JSON.stringify(descriptors)).digest('hex')
    const payload = 'XCHAIN_CHAIN_REGISTRY_V1|' + generatedAt + '|' + digest
    return {
        generatedAt,
        descriptors,
        signer_pubkey: identity.getPubkeyHex(),
        signature: identity.sign(payload),
    }
}

describe('attest mirror DOGE hub identity override', function () {
    it('keeps every environment value a string, so the all-digit key survives compose', function () {
        const env = dogeOverrideEnv()
        for (const [name, value] of Object.entries(env)) {
            assert.strictEqual(typeof value, 'string', name + ' parses as ' + typeof value)
        }
        assert.match(env.SIGNING_PRIVKEY_HEX, /^[0-9]{64}$/)
        assert.strictEqual(env.SIGNING_PRIVKEY_HEX.length, 64)
    })

    it('seats the dedicated identity loaded through each supported hub lifecycle', async function () {
        const env = dogeOverrideEnv()
        assert.strictEqual(env.HUB_NETWORK, 'regtest')
        assert.match(env.ORACLE_EPOCH_START || '', /^\d{13}$/)
        for (const version of HUB_VERSIONS) {
            const identity = await loadIdentity(version, env)
            assert.ok(identity, version + ' hub did not load an identity')
            assert.strictEqual(identity.getPubkeyHex(), EXPECTED_PUBKEY)
            const url = 'fixture://' + version
            const seated = await hubIdentity.assertRunningHubHoldsKey(EXPECTED_PUBKEY, {
                urls: [url], get: async () => ({ data: signedRegistry(identity) }),
            })
            assert.strictEqual(seated.url, url)
        }
    })
})
