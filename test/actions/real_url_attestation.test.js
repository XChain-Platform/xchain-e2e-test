// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

/**
 * REAL-URL attestation round-trip with a 3-validator quorum.
 *
 * Unlike test/actions/attestation.test.js (which hand-signs a HARDCODED body),
 * this test fetches a REAL public URL through the production http_get provider
 * (xchain-hub/src/providers/http_get.js) and signs THAT body. It is the
 * non-federation analogue of test/federation/multiHubAttestation.test.js: the
 * GET is 100% real; only the validator orchestration is in-test (3 staked
 * MockAttestationValidators sign the fetched body instead of 3 live hubs).
 *
 * Flow:
 *   1. Stake 3 attestation validators, each from its own funded source.
 *   2. Deploy a contract that emits attestation.request('http_get', url,
 *      'handleResponse', [...], { redundancy: 3 }).
 *   3. EXECUTE -> indexer writes a pending attests row (the real URL lands in
 *      the `payload` column).
 *   4. Fetch the real URL via the REAL http_get provider -> { body, meta }.
 *   5. Sign that real body with the request's responsible 3 validators and
 *      broadcast ATTEST v1. The indexer verifies 3/3, fulfills, fires callback.
 *   6. Assert the contract state holds the REAL body byte-for-byte.
 *
 * REQUIRES A CLEAN VALIDATOR SET: the indexer filters response signatures to
 * the deterministic responsible set (top-REDUNDANCY by SHA256(request_id||
 * pubkey) over ALL staked attestation validators). With pre-existing validators
 * we don't control, our 3 keys may not be selected and quorum fails. Run on a
 * freshly-reset regtest chain.
 *
 *   xchain-node reset all bitcoin regtest
 *   xchain-node e2etest bitcoin realUrlAttestation
 */

const assert = require('assert')
const internalPath = require('path')
const internalFs = require('fs')

const cryptoHelper = require('../helpers/core/cryptoHelper')
const stakeHelper = require('../helpers/stakeHelper')
const gasHelper = require('../helpers/gasHelper')
const vmHelper = require('../helpers/vmHelper')
const attestationHelper = require('../helpers/attestationHelper')
const { skipIfResponseMirrorEra } = require('../helpers/attestLegacyResponsePath')

// Resolve the REAL http_get provider from the bundled (in-image) xchain-hub,
// falling back to the monorepo sibling for local dev. Mirrors the loader in
// test/federation/multiHubAttestation.test.js.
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
const httpGet = require(internalHubBase + '/src/providers/http_get.js')

// Deterministic public endpoint: a fixed jsonplaceholder resource returns the
// same body byte-for-byte for the same path, so byte_equality consensus is
// satisfiable. (No time/price/counter fields.)
const REAL_URL = 'https://jsonplaceholder.typicode.com/todos/1'

const CONTRACT_CODE = `
module.exports = {
    meta: { name: 'Real URL Asker', description: 'Requests a quorum attestation over a real URL.', version: '1.0.0' },
    askOracleQuorum: function(xchain) {
        var url = xchain.getInputParam(0);
        var requestId = xchain.attestation.request(
            'http_get',
            url,
            'handleResponse',
            ['ctx-realurl'],
            { redundancy: 3, deadlineBlocks: 20 }
        );
        xchain.state.set('quorum_request_id', requestId);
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

let operatorAddr  = null
let contractIndex = null
const stakedValidators = []   // full set, mirrors the indexer's responsible-set input

// Stake a validator from its OWN distinct funded source (SWQ source-dedup
// collapses same-source keys into one responsible-set slot).
async function stakeValidatorFromOwnSource(v) {
    const stakeSource = await cryptoHelper.getNewFundedAddress(
        'realurl-val', COIN, NETWORK, null, 'legacy', stakedValidators.length, 0.02
    )
    // 15000 clears BOTH the attestation capability min_stake (1000) and the
    // http_get PROVIDER floor (10000), enforced on the responsible set
    // at/above STAKE_WEIGHTED_QUORUM (armed at genesis on regtest).
    await gasHelper.ensureGasBalance(stakeSource, '20000')
    await stakeHelper.sendStakeV1(stakeSource, '15000.00000000', v.pubkey, v.privateKey)
    v.source = stakeSource.address
    stakedValidators.push(v)
    // Session-wide registration; the signer computation below ranks over the
    // WHOLE session set, not this suite's slice (see attestationHelper).
    attestationHelper.registerStakedValidator(v)
    return v
}

async function setupRealUrlAttestation() {
    if (COIN_CODE !== 'BTC') {
        console.log('Attestation rides on BTC-only STAKE + EXECUTE; skipping on ' + COIN_CODE)
        this.skip()
        return
    }

    operatorAddr = await cryptoHelper.getNewFundedAddress(
        'realurl-op', COIN, NETWORK, null, 'legacy', 0, 0.02
    )
    await gasHelper.ensureGasBalance(operatorAddr, '5000')

    // Stake three validators of our own. The chain is SHARED with every suite
    // that ran before this one, so these are NOT assumed to be the only
    // qualifying keys: signer selection ranks over the session-wide registry.
    for (let i = 0; i < 3; i++) {
        await stakeValidatorFromOwnSource(new attestationHelper.MockAttestationValidator())
    }
    // Activation delay AND snapshot burial: a request at height H resolves its
    // responsible set at H-6, so mining only the delay leaves all three invisible
    // and every redundancy=3 request is rejected at admission.
    await regtestMinerConnector.generateBlocks(stakeHelper.ATTESTATION_STAKE_VISIBLE_BLOCKS)
    // The encoder refuses UTXO selection while the tracker trails the node, so the
    // next tx build races these blocks unless the tracker is caught up first.
    await utxoTrackerConnector.requireSync()

    const deploy = await vmHelper.sendDeployV0(operatorAddr, CONTRACT_CODE, 500000)
    assert.strictEqual(deploy.contract.status, 'valid', 'deploy status: ' + deploy.contract.status)
    contractIndex = deploy.contract.action_index
}

async function fetchRealUrl() {
    // 2. REAL fetch through the production http_get provider. This is the
    //    actual outbound HTTPS GET - no mock, no local server.
    const fetched = await httpGet.fetch(REAL_URL, { maxResponseBytes: 32768, timeoutMs: 10000 })
    const realBody = fetched.body.toString('utf8')
    const realMeta = String(fetched.meta)   // HTTP status code, part of the signing message
    console.log('LIVE FETCH  status=' + realMeta + '  bytes=' + Buffer.byteLength(realBody, 'utf8'))
    console.log('LIVE BODY   ' + JSON.stringify(realBody))
    return { realBody, realMeta }
}

async function broadcastRealUrlResponse(requestId, realBody, realMeta, signers) {
    return attestationHelper.broadcastAttestationResponse(operatorAddr, {
        requestId:       requestId,
        providerId:      'http_get',
        responsePayload: realBody,
        status:          'ok',
        meta:            realMeta,
        validators:      signers
    })
}

async function waitForValidResponse(requestId) {
    return indexerDatabase.waitForAttestationResponse({
        requestId:      requestId,
        responseStatus: 'ok',
        status:         'valid'
    }, 120000)
}

async function findFulfilledRequest(requestId) {
    return indexerDatabase.checkAttestationRequest({
        requestId:     requestId,
        requestStatus: 'fulfilled'
    })
}

async function readCallbackState() {
    const cbStatus  = await indexerDatabase.getContractState(contractIndex, 'callback_status')
    const cbPayload = await indexerDatabase.getContractState(contractIndex, 'callback_payload')
    const cbContext = await indexerDatabase.getContractState(contractIndex, 'callback_context')
    return { cbStatus, cbPayload, cbContext }
}

describe('REAL-URL attestation: 3-validator quorum over a live https GET', function () {
    this.timeout(10 * 60 * 1000)
    before(setupRealUrlAttestation)

    it('fetches the real URL, reaches 3/3 quorum, and writes the live body to state', async function () {
        if (skipIfResponseMirrorEra(this, NETWORK)) return
        // 1. EXECUTE -> pending ATTEST v0 request (the real URL is the payload).
        const exec = await vmHelper.sendExecuteV0(operatorAddr, contractIndex, 'askOracleQuorum', [REAL_URL])
        assert.strictEqual(exec.execution.status, 'valid', 'execute status: ' + exec.execution.status)

        const request = await indexerDatabase.waitForAttestationRequest({
            txHash:        exec.txHash,
            requestStatus: 'pending'
        })
        assert(request, 'pending attestation request row should exist')
        assert.strictEqual(request.provider_id, 'http_get')
        assert.strictEqual(Number(request.redundancy), 3)
        assert.strictEqual(request.payload, REAL_URL, 'the real URL should be stored as the request payload')
        const requestId = request.request_id

        const { realBody, realMeta } = await fetchRealUrl()
        assert.strictEqual(realMeta, '200', 'expected HTTP 200 from the live endpoint')

        // 3. Sign the REAL body with the request's responsible validators and
        //    broadcast the ATTEST v1. Ranked over the SESSION set: on the shared
        //    action-suite chain, earlier suites' validators are in the indexer's
        //    ranking too, so the responsible 3 may include theirs. Every session
        //    key is signable in-process, so quorum is reachable either way.
        const signers = attestationHelper.computeResponsibleSigners(
            requestId, 3, attestationHelper.getSessionStakedValidators())
        assert.strictEqual(signers.length, 3, 'expected 3 responsible signers from the session set')
        await broadcastRealUrlResponse(requestId, realBody, realMeta, signers)

        // 4. Indexer accepts 3/3, response lands valid.
        const response = await waitForValidResponse(requestId)
        assert(response, 'attestation response row should land status=ok / valid')
        assert.strictEqual(response.response_payload, realBody, 'on-chain response_payload should be the live body')

        const sigs = await indexerDatabase.getAttestationValidatorSignatures(response.action_index)
        assert.strictEqual(sigs.length, 3, 'should have exactly 3 verified validator signatures, got ' + sigs.length)

        // 5. Request flips to fulfilled and the callback fires.
        const fulfilled = await findFulfilledRequest(requestId)
        assert(fulfilled, 'request_status should flip to fulfilled')
        assert(response.callback_execute_action_index, 'callback_execute_action_index should be set')

        // 6. Contract state holds the REAL body byte-for-byte.
        const { cbStatus, cbPayload, cbContext } = await readCallbackState()
        assert.strictEqual(JSON.parse(cbStatus.state_value),  'ok')
        assert.strictEqual(JSON.parse(cbPayload.state_value), realBody)
        assert.strictEqual(JSON.parse(cbContext.state_value), 'ctx-realurl')

        // Sanity: the live body really is the todos/1 resource.
        const obj = JSON.parse(realBody)
        assert.strictEqual(obj.id, 1)
        assert.strictEqual(obj.userId, 1)
        assert.strictEqual(obj.title, 'delectus aut autem')
        assert.strictEqual(obj.completed, false)
    })
})
