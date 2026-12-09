/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 * E2E test: Phase B live PBFT through MultiValidatorHub
 *
 * Drives an ATTEST v0 (request)(redundancy=3) end-to-end through three
 * real in-process xchain-hub instances (via MultiValidatorHub):
 *
 *   1. Stake each hub's pubkey on-chain so the attestation capability
 *      snapshot includes all three.
 *   2. Deploy a contract that calls xchain.attestation.request('http_get',
 *      url, 'handleResponse', [...], { redundancy: 3 }).
 *   3. EXECUTE the contract.
 *   4. The three hubs poll the indexer, detect the request, each fetches
 *      the body via http_get, broadcasts ATTEST_PROPOSE; PBFT runs
 *      PROPOSE, PREPARE and COMMIT; every hub stores the finalized response.
 *   5. The response is delivered through the indexer's hub mirror table. The
 *      indexer verifies it, synthesizes ATTEST v1 and fires the callback EXECUTE;
 *      contract state records the response payload.
 *
 * Unlike test/actions/attestation.test.js (which uses MockAttestationValidator
 * and broadcasts a hand-signed response, bypassing the hub), this test
 * exercises the full validator-side pipeline.
 *
 ********************************************************************/

const dotenv = require('dotenv')
dotenv.config({ quiet: true })

// MultiValidatorHub uses in-process hubs that fetch the test URL via
// the http_get provider. Test URL points at a local HTTP server, which
// the provider's https-only check rejects, so patch the provider's fetch
// at module level (before any hub starts) so http:// is accepted.
// This affects only the test process; production code unchanged.
// Resolution mirrors multiValidatorHubHelper's loader: env override,
// then bundled (in-image) location, then monorepo-dev sibling.
const internalPath = require('path')
const internalFs = require('fs')
const internalHubBase = (function () {
    const candidates = [
        process.env.XCHAIN_HUB_PATH,
        internalPath.resolve(__dirname, '../../xchain-hub'),
        internalPath.resolve(__dirname, '../../../xchain-hub')
    ].filter(Boolean)
    for (const c of candidates) {
        if (internalFs.existsSync(internalPath.join(c, 'src/providers/http_get.js'))) return c
    }
    return candidates[candidates.length - 1]
})()
const HUB_HTTP_GET_PATH = internalHubBase + '/src/providers/http_get.js'
const httpGet = require(HUB_HTTP_GET_PATH)
const internalOrigFetch = httpGet.fetch
httpGet.fetch = async function internalTestPatchedFetch(payload, options) {
    if (typeof payload === 'string' && payload.startsWith('http://')) {
        const axios = require('axios')
        const res = await axios.get(payload, {
            responseType: 'arraybuffer',
            timeout: (options && options.timeoutMs) || 10000,
            maxRedirects: 0,
            validateStatus: () => true
        })
        return { body: Buffer.from(res.data), meta: String(res.status) }
    }
    return internalOrigFetch(payload, options)
}

const assert = require('assert')
const http   = require('http')

const cryptoHelper = require('../helpers/core/cryptoHelper')
const stakeHelper = require('../helpers/stakeHelper')
const gasHelper = require('../helpers/gasHelper')
const vmHelper = require('../helpers/vmHelper')
const { MultiValidatorHub } = require('../helpers/multiValidatorHubHelper')
const { requireFederationEnv, assertCleanValidatorSet } = require('../helpers/federationGuards')
const {
    REGTEST_RESPONSE_MIRROR_CONFIG,
    waitForHubResponseRows,
    mirrorResponseToIndexer
} = require('./support/attest_response_mirror_delivery')

async function internalSettleStack() {
    // Wait until mempool is empty + tracker is caught up, so subsequent
    // encoder UTXO lookups (with unconfirmed=false) see fully-confirmed
    // state instead of mid-flight mempool entries.
    await utxoTrackerConnector.quiesce({ timeoutMs: 30000, pollMs: 250, regtestMiner: regtestMinerConnector })
}

const FIXED_BODY = '{"score":42,"meta":"multihub"}'

let mvh           = null
let httpServer    = null
let testUrl       = null
let contractIndex = null
let owner         = null
const stakers       = []   // [{addressInfo, pubkey}]

const CONTRACT_CODE = `
module.exports = {
    meta: { name: 'Multi Hub Asker', description: 'Requests a URL attestation answered by several hubs.', version: '1.0.0' },
    askOracle: function(xchain) {
        var url = xchain.getInputParam(0);
        var requestId = xchain.attestation.request(
            'http_get',
            url,
            'handleResponse',
            ['ctx-mvh'],
            { redundancy: 3, deadlineBlocks: 30 }
        );
        xchain.state.set('pending_request_id', requestId);
        return requestId;
    },
    handleResponse: function(xchain) {
        xchain.state.set('callback_request_id',  xchain.getInputParam(0));
        xchain.state.set('callback_provider_id', xchain.getInputParam(1));
        xchain.state.set('callback_status',      xchain.getInputParam(2));
        xchain.state.set('callback_payload',     xchain.getInputParam(3));
        xchain.state.set('callback_context',     xchain.getInputParam(4));
    }
};
`

async function startHttpServer() {
    // 1) Start a local HTTP server returning a fixed body. All three hubs
    //    fetch the same URL; byte_equality consensus converges trivially.
    await new Promise((resolve) => {
        httpServer = http.createServer((internalReq, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(FIXED_BODY)
        })
        httpServer.listen(0, '127.0.0.1', () => {
            const port = httpServer.address().port
            testUrl = 'http://127.0.0.1:' + port + '/score'
            resolve()
        })
    })
}

async function startAndStakeHubs() {
    // 2) Bring up three in-process hubs. Each gets its own DB + P2P port
    //    + Ed25519 signing key.
    mvh = new MultiValidatorHub({
        count: 3,
        extraP2pConfig: REGTEST_RESPONSE_MIRROR_CONFIG
    })
    await mvh.start()
    const pubkeys = mvh.getPubkeys()

    // 3) Fund three operator addresses and stake each hub's pubkey from
    //    a separate source. The hubs poll the indexer for stake state,
    //    so once stakes confirm + activate, capability snapshots include
    //    all three pubkeys. Quiesce between fund and mint each iteration
    //    so the encoder's unconfirmed=false UTXO lookup sees a clean
    //    confirmed view (otherwise it sporadically crashes when the
    //    tracker is mid-batch).
    for (let i = 0; i < pubkeys.length; i++) {
        const addr = await cryptoHelper.getNewFundedAddress(
            'mvh-staker-' + i, COIN, NETWORK, null, 'legacy', 0, 0.02
        )
        await internalSettleStack()
        // 15000 clears BOTH the attestation capability min_stake (1000) and the
        // http_get PROVIDER floor (10000), enforced on the responsible set
        // at/above STAKE_WEIGHTED_QUORUM (armed at genesis on regtest).
        await gasHelper.ensureGasBalance(addr, '20000')
        await internalSettleStack()
        const result = await stakeHelper.sendStakeV1(addr, '15000.00000000', pubkeys[i],
            mvh.identities[i].privkeyHex)
        assert.strictEqual(result.stake.status, 'valid', 'stake ' + i + ' should be valid')
        stakers.push({ addressInfo: addr, pubkey: pubkeys[i] })
    }
}

async function prepareContract() {
    // 4) Advance past the activation window AND the snapshot burial, so all three
    //    stakes are SELECTABLE when the hubs query the capability snapshot: that
    //    lookup resolves at the request's block minus CANONICAL_REORG_BUFFER, so
    //    the activation delay alone is 6 blocks short. Then wait for the stack to
    //    fully settle so the owner's funding doesn't land into a contended mempool.
    await regtestMinerConnector.generateBlocks(stakeHelper.ATTESTATION_STAKE_VISIBLE_BLOCKS)
    await internalSettleStack()

    // 5) Fund a separate contract owner + deploy the request contract.
    owner = await cryptoHelper.getNewFundedAddress(
        'mvh-owner', COIN, NETWORK, null, 'legacy', 0, 0.02
    )
    // Make sure the funding tx is fully confirmed (not mempool-only)
    // before MINT: the encoder's unconfirmed=false lookup needs confirmed
    // UTXOs. Quiesce after explicitly mining a block forces this.
    await regtestMinerConnector.generateBlocks(2)
    await internalSettleStack()
    await gasHelper.ensureGasBalance(owner, '5000')

    const deploy = await vmHelper.sendDeployV0(owner, CONTRACT_CODE, 500000)
    assert.strictEqual(deploy.contract.status, 'valid', 'deploy should be valid')
    contractIndex = deploy.contract.action_index
}

async function setUpMultiHub(context) {
    // Loud-fail (in CI / the federation phase) or graceful-skip (ad-hoc dev)
    // on missing prerequisites; never silently green.
    if (!requireFederationEnv(context)) return
    // Responsible-set selection spans ALL staked validators. A polluted
    // chain makes this test's hubs unreliable to select. Fail fast.
    await assertCleanValidatorSet(indexerDatabase)
    await startHttpServer()
    await startAndStakeHubs()
    await prepareContract()
}

async function tearDownMultiHub() {
    if (httpServer) await new Promise((r) => httpServer.close(() => r()))
    if (mvh) {
        await mvh.stop()
        await mvh.dropDatabases()
    }
}

async function waitForMultiHubResponse(requestId) {
    // Hubs need CONFIRMATIONS (default 3) blocks past the request before
    // they fetch. Mine extras so the round actually fires within polling.
    await regtestMinerConnector.generateBlocks(6)

    // The hubs poll the indexer, run PBFT and each persist the finalized row.
    // This federation fixture hand-delivers one hub's row at the same mirror
    // table seam hub_db_sync owns in production, then mines the binding block.
    const hubRows = await waitForHubResponseRows({
        hubs: mvh.hubs,
        requestId,
        network: NETWORK,
        timeoutMs: 180_000
    })
    await mirrorResponseToIndexer(indexerDatabase, hubRows[0])
    await regtestMinerConnector.generateBlocks(2)
    const response = await indexerDatabase.waitForAttestationResponse({
        requestId:      requestId,
        responseStatus: 'ok',
        status:         'valid'
    }, 180_000)
    return { hubRows, response }
}

function assertHubResponseRows(rows, pubkeys) {
    for (const row of rows) {
        assert.strictEqual(row.status, 'ok', 'each hub should hold an ok response')
        assert.strictEqual(row.response_payload, FIXED_BODY, 'each hub should hold the agreed payload')
        const hubSignatures = JSON.parse(row.signatures)
        assert(hubSignatures.length >= 3,
            'each hub response should carry at least 3 signatures, got ' + hubSignatures.length)
        const signedBy = new Set(hubSignatures.map((signature) => String(signature.pubkey).toLowerCase()))
        for (const pubkey of pubkeys)
            assert(signedBy.has(pubkey.toLowerCase()), 'hub response omitted signer ' + pubkey.slice(0, 16) + '...')
    }
}

describe('Phase B: multi-hub PBFT for ATTEST v0 (request) (redundancy=3)', function () {
    // Big budget: 3 hubs × (start + DB init) + on-chain staking + activation wait
    // + contract deploy/execute + PBFT round-trip + block confirmations.
    this.timeout(10 * 60 * 1000)

    before(async function () {
        await setUpMultiHub(this)
    })

    after(tearDownMultiHub)

    it('drives a redundancy=3 request through real PBFT and fires the callback', async function () {
        // EXECUTE the contract. This emits ATTEST v0 (request)(redundancy=3).
        const exec = await vmHelper.sendExecuteV0(owner, contractIndex, 'askOracle', [testUrl])
        assert.strictEqual(exec.execution.status, 'valid', 'execute should be valid')

        const request = await indexerDatabase.waitForAttestationRequest({
            txHash:        exec.txHash,
            requestStatus: 'pending'
        })
        assert(request, 'pending attestation_requests row should exist')
        assert.strictEqual(Number(request.redundancy), 3)
        const requestId = request.request_id

        const delivered = await waitForMultiHubResponse(requestId)
        const response = delivered.response
        assert(response, 'mirror response should synthesize a valid ATTEST v1 row')
        assert.strictEqual(response.tx_hash, null, 'mirror response should have no chain transaction')

        assertHubResponseRows(delivered.hubRows, mvh.getPubkeys())

        const sigs = await indexerDatabase.getAttestationValidatorSignatures(response.action_index)
        assert(sigs.length >= 3, 'expected ≥3 verified validator signatures, got ' + sigs.length)
        const sigPubkeys = new Set(sigs.map(s => String(s.validator_pubkey).toLowerCase()))
        for (const pk of mvh.getPubkeys()) {
            assert(sigPubkeys.has(pk.toLowerCase()), 'expected sig from hub pubkey ' + pk.slice(0, 16) + '...')
        }

        const fulfilled = await indexerDatabase.checkAttestationRequest({
            requestId:     requestId,
            requestStatus: 'fulfilled'
        })
        assert(fulfilled, 'request_status should be fulfilled')

        assert(response.callback_execute_action_index, 'callback_execute_action_index should be set')

        const cbStatus  = await indexerDatabase.getContractState(contractIndex, 'callback_status')
        const cbPayload = await indexerDatabase.getContractState(contractIndex, 'callback_payload')
        const cbContext = await indexerDatabase.getContractState(contractIndex, 'callback_context')
        assert(cbStatus,  'callback_status state should exist')
        assert(cbPayload, 'callback_payload state should exist')
        assert.strictEqual(JSON.parse(cbStatus.state_value),  'ok')
        assert.strictEqual(JSON.parse(cbPayload.state_value), FIXED_BODY)
        assert.strictEqual(JSON.parse(cbContext.state_value), 'ctx-mvh')
    })
})
