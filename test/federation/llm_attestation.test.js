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
 * E2E test: LLM attestation provider, redundancy=1
 *
 * Drives an ATTEST v0 (request, provider='llm', redundancy=1) through a
 * single in-process xchain-hub via the LLM provider's `claude_spawn`
 * transport. Single-validator means no PBFT. The one responsible hub
 * fetches via the spawned `claude` CLI; its response reaches the indexer
 * by the route the request's era names (the mirror table seam, or the
 * leader's on-chain broadcast).
 *
 * Auth: HUB_CLAUDE_CONFIG_DIR points at a dir populated by a prior
 *   `CLAUDE_CONFIG_DIR=<dir> claude login`. The hub's `claude-spawn`
 *   inherits that dir into the spawned CLI's env, which finds the
 *   stored OAuth token + refresh token in `.credentials.json`.
 *
 ********************************************************************/

const dotenv = require('dotenv')
dotenv.config({ quiet: true })

const assert = require('assert')

const cryptoHelper = require('../helpers/core/cryptoHelper')
const stakeHelper = require('../helpers/stakeHelper')
const gasHelper = require('../helpers/gasHelper')
const vmHelper = require('../helpers/vmHelper')
const transactionHelper = require('../helpers/core/transactionHelper')
const { MultiValidatorHub, loadHubModule } = require('../helpers/multiValidatorHubHelper')
const { requireFederationEnv, assertCleanValidatorSet } = require('../helpers/federationGuards')
const { REGTEST_RESPONSE_MIRROR_CONFIG } = require('./support/attest_response_mirror_delivery')
const { recordingBroadcastHook, deliverRequestResponse } = require('./support/attest_response_delivery')

async function internalSettleStack() {
    await utxoTrackerConnector.quiesce({ timeoutMs: 30000, pollMs: 250, regtestMiner: regtestMinerConnector })
}

let mvh           = null
let contractIndex = null
let owner         = null
let publisher     = null   // recordingBroadcastHook over a funded publisher address

// The contract embeds a deterministic arithmetic prompt. A model that
// answers anything other than "4" is broken. The single-hub path runs the
// provider's `agree([proposal])` (which trivially returns that proposal
// when redundancy=1), so we don't need exact-string equivalence across
// multiple model calls.
const CONTRACT_CODE = `
module.exports = {
    meta: { name: 'LLM Asker', description: 'Requests an LLM attestation over a prompt envelope.', version: '1.0.0' },
    askLlm: function(xchain) {
        var envelope = xchain.getInputParam(0);
        var requestId = xchain.attestation.request(
            'llm',
            envelope,
            'handleResponse',
            ['ctx-llm'],
            { redundancy: 1, deadlineBlocks: 20 }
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

async function setUpLlmHub(context) {
    // Loud-fail (in CI / the federation phase) or graceful-skip (ad-hoc dev)
    // on missing prerequisites, including the claude_spawn config dir.
    if (!requireFederationEnv(context, { needsClaudeConfig: true })) return
    // redundancy=1 → the single hub must be the sole responsible validator,
    // so the chain must have no other active stakes. Fail fast if it does.
    await assertCleanValidatorSet(indexerDatabase)

    // The forward override keeps the signed effective_time of a response within reach of the
    // blocks this drill mines.
    mvh = new MultiValidatorHub({ count: 1, extraP2pConfig: REGTEST_RESPONSE_MIRROR_CONFIG })
    await mvh.start()
    const pubkey = mvh.getPubkeys()[0]

    // Stake the single hub. Two floors apply: the `attestation` capability
    // min_stake is 1000 XCHAIN (see xchain-indexer/src/coins/BTC.js), and the llm
    // PROVIDER floor is 25000, which the responsible-set derivation
    // enforces at/above STAKE_WEIGHTED_QUORUM (armed at genesis on regtest).
    // 30000 clears both.
    const staker = await cryptoHelper.getNewFundedAddress(
        'llm-staker', COIN, NETWORK, null, 'legacy', 0, 0.02
    )
    await internalSettleStack()
    await gasHelper.ensureGasBalance(staker, '35000')
    await internalSettleStack()
    const stakeResult = await stakeHelper.sendStakeV1(staker, '30000.00000000', pubkey,
        mvh.identities[0].privkeyHex)
    assert.strictEqual(stakeResult.stake.status, 'valid', 'stake should be valid')

    // Activation window AND snapshot burial: the responsible set resolves at the
    // request's block minus CANONICAL_REORG_BUFFER, so the delay alone is 6 short.
    await regtestMinerConnector.generateBlocks(stakeHelper.ATTESTATION_STAKE_VISIBLE_BLOCKS)
    await internalSettleStack()

    // Fund + deploy
    owner = await cryptoHelper.getNewFundedAddress(
        'llm-owner', COIN, NETWORK, null, 'legacy', 0, 0.02
    )
    await regtestMinerConnector.generateBlocks(2)
    await internalSettleStack()
    await gasHelper.ensureGasBalance(owner, '5000')

    const deploy = await vmHelper.sendDeployV0(owner, CONTRACT_CODE, 500000)
    assert.strictEqual(deploy.contract.status, 'valid', 'deploy should be valid')
    contractIndex = deploy.contract.action_index

    // Publisher address for the broadcast hook.
    const publisherAddr = await cryptoHelper.getNewFundedAddress(
        'llm-publisher', COIN, NETWORK, null, 'legacy', 0, 0.02
    )
    await regtestMinerConnector.generateBlocks(2)
    await internalSettleStack()
    publisher = recordingBroadcastHook((wirePayload, onBroadcast) =>
        transactionHelper.createAndSendTransaction(publisherAddr, wirePayload, null, [], null, null, false,
            { onBroadcast }))
    mvh.setBroadcastHook(publisher.hook)
}

async function tearDownLlmHub() {
    if (mvh) {
        await mvh.stop()
        await mvh.dropDatabases()
    }
}

async function executeLlmRequest() {
    const envelope = JSON.stringify({
        prompt: 'What is 2 plus 2? Reply with only the number, nothing else.',
        max_tokens: 16
    })
    return vmHelper.sendExecuteV0(owner, contractIndex, 'askLlm', [envelope])
}

async function waitForLlmResponse(request) {
    // Mines past CONFIRMATIONS, then takes the route the hubs' own era predicate names: the
    // mirrored row (mined on until the indexer tip reaches its effective_time) or the leader's
    // broadcast. Generous budget: claude CLI cold-start + completion.
    const delivered = await deliverRequestResponse({
        eraModule: loadHubModule('src/attestation/response_mirror_era.js'),
        request,
        network: NETWORK,
        hubs: mvh.hubs,
        recorder: publisher,
        indexerDatabase,
        mine: (n) => regtestMinerConnector.generateBlocks(n),
        timeoutMs: 240_000
    })
    return delivered.response
}

describe('LLM attestation provider: redundancy=1 via claude_spawn', function () {
    this.timeout(10 * 60 * 1000)

    before(async function () {
        await setUpLlmHub(this)
    })

    after(tearDownLlmHub)

    it('fetches via claude_spawn and fires the callback', async function () {
        const exec = await executeLlmRequest()
        assert.strictEqual(exec.execution.status, 'valid', 'execute should be valid')

        const request = await indexerDatabase.waitForAttestationRequest({
            txHash:        exec.txHash,
            requestStatus: 'pending'
        })
        assert(request, 'pending attestation_requests row should exist')
        assert.strictEqual(Number(request.redundancy), 1)
        const requestId = request.request_id

        const response = await waitForLlmResponse(request)
        assert(response, 'attestation_responses row should land with status=ok')

        // Single validator → single signature
        const sigs = await indexerDatabase.getAttestationValidatorSignatures(response.action_index)
        assert(sigs.length >= 1, 'expected ≥1 verified validator signature, got ' + sigs.length)
        const sigPubkey = String(sigs[0].validator_pubkey).toLowerCase()
        assert.strictEqual(sigPubkey, mvh.getPubkeys()[0].toLowerCase(), 'sig pubkey should match the hub')

        // Request fulfilled
        const fulfilled = await indexerDatabase.checkAttestationRequest({
            requestId:     requestId,
            requestStatus: 'fulfilled'
        })
        assert(fulfilled, 'request_status should be fulfilled')

        // Callback fired
        assert(response.callback_execute_action_index, 'callback_execute_action_index should be set')
        const cbStatus  = await indexerDatabase.getContractState(contractIndex, 'callback_status')
        const cbPayload = await indexerDatabase.getContractState(contractIndex, 'callback_payload')
        const cbContext = await indexerDatabase.getContractState(contractIndex, 'callback_context')
        assert(cbStatus,  'callback_status state should exist')
        assert(cbPayload, 'callback_payload state should exist')
        assert.strictEqual(JSON.parse(cbStatus.state_value), 'ok')
        assert.strictEqual(JSON.parse(cbContext.state_value), 'ctx-llm')
        // Body sanity: the model's answer should contain "4"
        const payloadStr = JSON.parse(cbPayload.state_value)
        assert(/4/.test(payloadStr), 'callback payload should contain "4", got: ' + JSON.stringify(payloadStr))
    })
})
