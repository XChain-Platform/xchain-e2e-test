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

const CROSS_CHAIN_STAKE = '5000.00000000'
const STAKE_FUNDING = '6000'
const STAKE_SETTLE_BLOCKS = 14
const GAS_TICK = 'XCHAIN'
const GAS_ISSUE_WAIT_MS = 240000
const hubIdentityProof = require('./regtestHubIdentity')
const HUB_SIGNING_SEED = hubIdentityProof.DOGE_FEDERATION_HUB_SEED
const HUB_SIGNING_PUBKEY = hubIdentityProof.DOGE_FEDERATION_HUB_PUBKEY

let requested = false
let setupPromise = null

function request() { requested = true }

async function readCrossChainMember(active, pubkey) {
    const health = await active.indexerConnector.health()
    if (!health || health.lastIndexedBlock === null || health.lastIndexedBlock === undefined)
        throw new Error('BTC indexer health did not report lastIndexedBlock')
    const set = await active.indexerConnector.getCapabilityValidators(
        'cross_chain', health.lastIndexedBlock, CROSS_CHAIN_STAKE)
    if (!set || !Array.isArray(set.validators))
        throw new Error('BTC indexer did not return the cross_chain validator set')
    return set.validators.find((row) => String(row.pubkey || '').toLowerCase() === pubkey) || null
}

async function settleStake(active, stake) {
    const block = Number(stake && stake.block_index)
    if (!Number.isFinite(block)) throw new Error('Bridge federation STAKE has no block_index')
    await active.regtestMinerConnector.generateBlocks(STAKE_SETTLE_BLOCKS)
    const indexed = await active.indexerConnector.waitForIndexedBlock(
        block + STAKE_SETTLE_BLOCKS, 120000)
    if (!indexed) throw new Error('BTC indexer did not reach the bridge federation activation height')
}

// The staker is funded with XCHAIN on BTC, and a MINT of an unknown tick is
// invalid, so a fresh venue needs the token before the first federation mint.
// The generic gas bootstrap runs later and then finds the token and skips.
async function ensureGasToken(active) {
    if (await active.indexerDatabase.checkIssue({ tick: GAS_TICK, status: 'valid' })) return
    const issuer = await active.cryptoHelper.getNewFundedAddress(
        'GAS.TOKEN', 'bitcoin', 'regtest', null, 'legacy', 0, 1, false)
    await active.issueHelper.sendIssueV0Waiting(
        GAS_ISSUE_WAIT_MS, issuer, GAS_TICK, 100000000, 100000, 0, 'XChain GAS Token', 0)
}

async function seedMember(active, identity) {
    const existing = await readCrossChainMember(active, identity.pubkey)
    if (existing) return { created: false, member: existing }
    await ensureGasToken(active)
    const staker = await active.cryptoHelper.getNewFundedAddress(
        'bridge-federation-staker', 'bitcoin', 'regtest', null, 'legacy', 0, 1, false)
    await active.gasHelper.ensureGasBalance(staker, STAKE_FUNDING)
    const result = await active.stakeHelper.sendStakeV1(
        staker, CROSS_CHAIN_STAKE, identity.pubkey, identity.signingSeed)
    await settleStake(active, result.stake)
    const member = await readCrossChainMember(active, identity.pubkey)
    if (!member) throw new Error('Configured hub did not enter the BTC cross_chain validator set')
    return { created: true, member }
}

function runtimeDependencies() {
    return {
        chainRail: require('./chainRail'),
        cryptoHelper: require('./core/cryptoHelper'),
        gasHelper: require('./gasHelper'),
        issueHelper: require('./issueHelper'),
        hubIdentityProof,
        stakeHelper: require('./stakeHelper'),
        stakeTeardown: require('./stakeTeardown'),
    }
}

async function runSetup(options) {
    const deps = options.deps || runtimeDependencies()
    const identity = { pubkey: HUB_SIGNING_PUBKEY, signingSeed: HUB_SIGNING_SEED }
    await deps.hubIdentityProof.assertRunningHubHoldsKey(identity.pubkey)
    const rail = await deps.chainRail.createRail('bitcoin', 'regtest')
    const result = await deps.chainRail.withRail(rail, () => seedMember({
        indexerConnector: global.indexerConnector,
        regtestMinerConnector: global.regtestMinerConnector,
        indexerDatabase: global.indexerDatabase,
        cryptoHelper: deps.cryptoHelper,
        issueHelper: deps.issueHelper,
        gasHelper: deps.gasHelper,
        stakeHelper: deps.stakeHelper,
    }, identity))
    // This root phase runs before test code can book any other stakes. Once the
    // member is proven active, retain it as venue baseline while leaving later
    // fixture stakes under the normal teardown policy.
    if (result.created) deps.stakeTeardown.reset({ signingPubkey: identity.pubkey })
    return result
}

async function setup(options = {}) {
    if (!requested || global.COIN_CODE !== 'DOGE' || global.NETWORK !== 'regtest')
        return { seeded: false }
    if (!setupPromise) setupPromise = runSetup(options)
    const result = await setupPromise
    console.log('[bridge federation] hub member ' + result.member.pubkey.slice(0, 12) +
        (result.created ? ' seated on BTC' : ' already active on BTC'))
    return { seeded: true, ...result }
}

function resetForTests() {
    requested = false
    setupPromise = null
}

module.exports = { request, setup, readCrossChainMember, _resetForTests: resetForTests }
