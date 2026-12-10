'use strict'

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('assert')
const helper = require('../../helpers/bridgeFederationSetup')
const { SIGNING_SEEDS, pubkeyForSeed } = require('../../helpers/rollcall_helper/federation')
const { DOGE_FEDERATION_HUB_PUBKEY, DOGE_FEDERATION_HUB_SEED } =
    require('../../helpers/regtestHubIdentity')

const PUBKEY = DOGE_FEDERATION_HUB_PUBKEY
const SIGNING_SEED = DOGE_FEDERATION_HUB_SEED

function fixtureDependencies(options, calls, indexerConnector, regtestMinerConnector) {
    return {
        issueHelper: { sendIssueV0Waiting: async (...args) => {
            calls.order.push('issue')
            calls.issueArgs = args
            options.tokenExists = true
        } },
        hubIdentityProof: { assertRunningHubHoldsKey: async (pubkey) => {
            calls.prove += 1
            calls.provedPubkey = pubkey
            if (options.wrongHubKey) throw new Error('no running hub proved the fixture key')
        } },
        chainRail: {
            createRail: async (coin, network) => {
                calls.createRail += 1
                calls.rail = { coin, network }
                return calls.rail
            },
            withRail: async (rail, fn) => {
                calls.withRail += 1
                const saved = { indexerConnector: global.indexerConnector,
                    indexerDatabase: global.indexerDatabase,
                    regtestMinerConnector: global.regtestMinerConnector }
                global.indexerConnector = indexerConnector
                global.regtestMinerConnector = regtestMinerConnector
                global.indexerDatabase = { checkIssue: async (query) => {
                    calls.checkIssue = query
                    return Boolean(options.tokenExists)
                } }
                try { return await fn(rail) }
                finally { Object.assign(global, saved) }
            },
        },
        cryptoHelper: { getNewFundedAddress: async (...args) => {
            calls.address += 1
            calls.addressArgs = args
            return { address: 'btc-staker' }
        } },
        gasHelper: { ensureGasBalance: async (...args) => {
            calls.order.push('fund')
            calls.fund += 1
            calls.fundArgs = args
        } },
        stakeHelper: { sendStakeV1: async (...args) => {
            calls.stake += 1
            calls.stakeArgs = args
            return { stake: { block_index: 101 } }
        } },
        stakeTeardown: { reset: (...args) => {
            calls.reset += 1
            calls.resetArgs = args
        } },
    }
}

function fixture(options = {}) {
    const calls = { createRail: 0, withRail: 0, prove: 0, address: 0, fund: 0,
        stake: 0, reset: 0, mine: [], wait: [], order: [] }
    let reads = 0
    const member = { pubkey: PUBKEY, source: 'staker' }
    const indexerConnector = {
        health: async () => ({ lastIndexedBlock: 100 + reads }),
        getCapabilityValidators: async (capability, block, minimum) => {
            calls.query = { capability, block, minimum }
            reads += 1
            const present = options.present || reads > 1
            return { validators: present ? [member] : [] }
        },
        waitForIndexedBlock: async (block, timeout) => {
            calls.wait.push({ block, timeout })
            return options.indexed !== false
        },
    }
    const regtestMinerConnector = {
        generateBlocks: async (count) => calls.mine.push(count),
    }
    const deps = fixtureDependencies(options, calls, indexerConnector, regtestMinerConnector)
    return { calls, deps }
}

describe('bridgeFederationSetup', () => {
    // A DOGE COIN_CODE left behind makes every later chainRail case read as an isolated DOGE rail.
    let savedGlobals
    beforeEach(() => {
        helper._resetForTests()
        savedGlobals = { COIN_CODE: global.COIN_CODE, NETWORK: global.NETWORK }
        global.COIN_CODE = 'DOGE'
        global.NETWORK = 'regtest'
    })

    afterEach(() => {
        Object.assign(global, savedGlobals)
    })

    it('is inert until a scoped suite requests federation setup', async () => {
        const { calls, deps } = fixture()
        assert.deepStrictEqual(await helper.setup({ deps, env: {} }), { seeded: false })
        assert.strictEqual(calls.createRail, 0)
    })

    it('seats the fixed hub identity through a real BTC STAKE v1 without venue identity env', async () => {
        const { calls, deps } = fixture()
        helper.request()
        const result = await helper.setup({ deps, env: {} })
        assert.strictEqual(result.created, true)
        assert.strictEqual(calls.prove, 1)
        assert.strictEqual(calls.provedPubkey, PUBKEY)
        assert.deepStrictEqual(calls.rail, { coin: 'bitcoin', network: 'regtest' })
        assert.strictEqual(calls.addressArgs[7], false, 'BTC setup must not recursively seed gas')
        assert.strictEqual(calls.fundArgs[1], '6000')
        assert.deepStrictEqual(calls.stakeArgs.slice(1), ['5000.00000000', PUBKEY, SIGNING_SEED])
        assert.deepStrictEqual(calls.query,
            { capability: 'cross_chain', block: 101, minimum: '5000.00000000' })
        assert.deepStrictEqual(calls.mine, [14])
        assert.deepStrictEqual(calls.wait, [{ block: 115, timeout: 120000 }])
        assert.strictEqual(calls.reset, 1, 'the persistent venue member becomes the pre-test baseline')
        assert.deepStrictEqual(calls.resetArgs, [{ signingPubkey: PUBKEY }])
    })

    it('keeps the dedicated hub key outside every roll-call reserved key', () => {
        const rosterSeeds = require('../../helpers/rollcall_helper/federation').federationRoster()
            .map(member => member.seed)
        assert.strictEqual(SIGNING_SEEDS.includes(SIGNING_SEED), false)
        assert.strictEqual(rosterSeeds.includes(SIGNING_SEED), false)
        assert.strictEqual(rosterSeeds.map(pubkeyForSeed).includes(PUBKEY), false)
    })

    it('refuses to stake when no running hub proves the dedicated key', async () => {
        const { calls, deps } = fixture({ wrongHubKey: true })
        helper.request()
        await assert.rejects(() => helper.setup({ deps }), /no running hub proved the fixture key/)
        assert.strictEqual(calls.prove, 1)
        assert.strictEqual(calls.createRail, 0)
        assert.strictEqual(calls.stake, 0)
    })

    it('creates the gas token before the first federation mint on a fresh stack', async () => {
        const { calls, deps } = fixture()
        helper.request()
        await helper.setup({ deps })
        assert.deepStrictEqual(calls.order, ['issue', 'fund'])
        assert.deepStrictEqual(calls.checkIssue, { tick: 'XCHAIN', status: 'valid' })
        assert.strictEqual(calls.issueArgs[2], 'XCHAIN')
        assert.strictEqual(calls.issueArgs[7], 0, 'the token is an open faucet with no premint')
    })

    it('leaves an existing gas token alone', async () => {
        const { calls, deps } = fixture({ tokenExists: true })
        helper.request()
        await helper.setup({ deps })
        assert.deepStrictEqual(calls.order, ['fund'])
    })

    it('reuses the fixed member when it is already active', async () => {
        const { calls, deps } = fixture({ present: true })
        helper.request()
        const result = await helper.setup({ deps })
        assert.strictEqual(result.created, false)
        assert.strictEqual(calls.address, 0)
        assert.strictEqual(calls.stake, 0)
        assert.strictEqual(calls.reset, 0)
    })

    it('runs once when multiple anchor files request the shared setup', async () => {
        const { calls, deps } = fixture({ present: true })
        helper.request()
        helper.request()
        const options = { deps }
        await Promise.all([helper.setup(options), helper.setup(options)])
        assert.strictEqual(calls.createRail, 1)
        assert.strictEqual(calls.withRail, 1)
    })

    it('does not adopt a stake before the BTC indexer reaches its settled height', async () => {
        const { calls, deps } = fixture({ indexed: false })
        helper.request()
        await assert.rejects(() => helper.setup({ deps }),
            /did not reach the bridge federation activation height/)
        assert.strictEqual(calls.reset, 0)
    })
})
