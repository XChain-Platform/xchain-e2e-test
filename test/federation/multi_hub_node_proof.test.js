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
 * E2E test: full-node tier (NODEPROOF) live possession proof
 *
 * Stands up three real in-process xchain-hub validators against the regtest
 * stack and proves the verified-full-node tier end to end:
 *
 *   - Hubs 0 + 1 are FULL validators (each wired to the regtest bitcoind RPC)
 *     and are the bootstrap GENESIS_VERIFIERS.
 *   - Hub 2 is a LIGHT validator (NO coin RPC). It stakes the full_node
 *     capability but cannot answer the possession challenge.
 *
 * Flow:
 *   1. Stake all three pubkeys above the full_node MIN_STAKE so the capability
 *      snapshot includes them (all three become "claimants").
 *   2. The FullNodeChallengeRound on each full hub derives the per-epoch
 *      challenge (challenge_id = sha256(network:epoch:ledger_hash:target)),
 *      answers it from its OWN bitcoind, runs the sign round, and the leader
 *      broadcasts a NODEPROOF verdict on-chain.
 *   3. The indexer validates the verdict and records full_node_verifications.
 *
 * Asserts: the two FULL hubs are verified (passed rows) and accrue passing
 * verdicts across epochs (a positive participation rate); the LIGHT hub is NOT
 * verified and accrues none, so it earns no full-node reward tranche. The tier is
 * REWARD-ONLY: non-participation is never slashed (carrot, not stick).
 *
 * The two-tranche reward SPLIT that follows from verification (oracle_base +
 * oracle_full_node) is a pure, deterministic function covered exhaustively by
 * the indexer unit tests (price.test.js "two-tranche full-node split" +
 * "reward derivation is order-independent"); driving a full PRICE oracle round
 * here would require the oracle subsystem (skipped by MultiValidatorHub), so it
 * is intentionally out of scope for this scenario. See README-NODEPROOF.md.
 *
 * VENUE: requires the regtest stack (bitcoind + decoder + indexer + MariaDB)
 * and FULLNODE_BTC_RPC_URL pointing at the regtest bitcoind JSON-RPC endpoint
 * (http://user:pass@host:port). Skips gracefully when prerequisites are absent.
 *
 * Spec: xchain-documentation/protocol/actions/NODEPROOF.md
 *
 ********************************************************************/

const dotenv = require('dotenv')
dotenv.config({ quiet: true })

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const {
    FIXED_SEEDS,
    assertGenesisVerifierIdentities,
    blocksToNextEpoch,
    seedGenesisVerifierEnv,
} = require('../helpers/nodeProofIdentities')
// Seed verifier identities before hub modules snapshot their bootstrap environment.
seedGenesisVerifierEnv(process.env)

const cryptoHelper       = require('../helpers/core/cryptoHelper')
const stakeHelper        = require('../helpers/stakeHelper')
const gasHelper          = require('../helpers/gasHelper')
const transactionHelper  = require('../helpers/core/transactionHelper')
const { MultiValidatorHub, ValidatorIdentity } = require('../helpers/multiValidatorHubHelper')
const drill = require('../helpers/node_proof_drill')
const { requireFederationEnv, assertCleanValidatorSet } = require('../helpers/federationGuards')

// Regtest bitcoind JSON-RPC endpoint (with creds) the FULL hubs answer from.
// Read process.env because every in-process regtest hub shares this RPC endpoint.
const COIN_RPC = process.env.FULLNODE_BTC_RPC_URL || ''

// Fix deterministic Ed25519 seeds for the three validators.
// Reuse keys because the indexer and hubs bootstrap from separate environments.

// Assign seeds 0+1 to the FULL hubs and genesis verifiers; assign seed 2 to the LIGHT hub.
// Apply the Compose override before the indexer starts through the isolated-stack driver.

// Hub v1.0.0 resolves consensus cadence from the coin registry. POLL_MS and
// COLLECT_MS control local timing; the other values support older checkouts.

// Preserve registry cadence 144/100 so every v1 hub evaluates identical consensus windows.
const FULLNODE_CFG = {
    CHALLENGE_INTERVAL_BLOCKS:    5,
    CONFIRM_DEPTH:                2,
    PROOF_WINDOW_BLOCKS:          30,   // verifier-eligibility window (how long a passed proof keeps a node able to vouch); small so epochs turn over quickly within the test
    VERDICT_ACCEPT_WINDOW_BLOCKS: 20,
    REWARD_SHARE:                 '0.25',
    POLL_MS:                      2000,
    COLLECT_MS:                   8000,   // long enough for the peer full hub's XNODE_ANSWER to reach the leader before the PASS list closes (so a verdict carries both, not just the leader)
    // GENESIS_VERIFIERS is also populated below for older hub checkouts.
}

async function internalSettleStack() {
    await utxoTrackerConnector.quiesce({ timeoutMs: 30000, pollMs: 250, regtestMiner: regtestMinerConnector })
}

// Run a raw query through the e2e indexer DB connector (pooled connection).
async function internalIdxQuery(sql, args) {
    const conn = await indexerDatabase.getConnection()
    try { return await conn.query(sql, args) }
    finally { await conn.release() }
}

async function internalWaitForRows(sql, args, timeoutMs = 120000, label = 'rows') {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const rows = await internalIdxQuery(sql, args)
        if (rows && rows.length > 0) return rows
        await regtestMinerConnector.generateBlocks(1)   // advance the tip so the engine ticks
        await new Promise(r => setTimeout(r, 2000))
    }
    throw new Error('timed out waiting for ' + label)
}

let mvh        = null
let identities = null
let fullPubkeys = []   // hubs 0,1
let lightPubkey = null // hub 2
let legPaths   = null  // per-leg spend log, spend-state and log directories
let consoleTee = null  // leg-wide capture of every in-process hub's output

function fullNodeEngines() {
    return mvh.hubs.map(hub => hub.getFullNodeChallenge && hub.getFullNodeChallenge()).filter(Boolean)
}

async function startNodeProofHubs() {
    // Fixed (deterministic) identities so GENESIS_VERIFIERS can name the two
    // full hubs AND match the regtest indexer's FULLNODE_GENESIS_VERIFIERS env.
    identities  = FIXED_SEEDS.map((seed) => {
        const vi = new ValidatorIdentity(seed)
        return { pubkeyHex: vi.getPubkeyHex(), privkeyHex: seed }
    })
    fullPubkeys = [identities[0].pubkeyHex, identities[1].pubkeyHex]
    lightPubkey = identities[2].pubkeyHex
    assertGenesisVerifierIdentities(identities)
    console.log('NODEPROOF genesis verifiers:')
    console.log('  ' + fullPubkeys.join(','))

    // Fresh spend log and spend-state per hub per leg: a reused log makes a later
    // leg refuse a repeated epoch height as already spent.
    legPaths = drill.createLegPaths({ hubCount: 3 })
    consoleTee = drill.teeConsole(path.join(legPaths.logDir, 'hubs.log'))
    mvh = new MultiValidatorHub({
        count: 3,
        perHubP2pConfig: index => drill.hubSpendConfig(legPaths, index),
        identities,
        fullnode: Object.assign({}, FULLNODE_CFG, { GENESIS_VERIFIERS: fullPubkeys }),
        // Hubs 0,1 = full (coin RPC); hub 2 = light (no coin node).
        coinRpcUrls: [COIN_RPC, COIN_RPC, null],
    })
    await mvh.start()
    await mvh.synchronizeNodeProofPollers()
    drill.assertNoEpochsPreSpent(
        fs.readFileSync(path.join(legPaths.logDir, 'hubs.log'), 'utf8'),
        fullNodeEngines())
}

async function stakeNodeProofClaimants() {
    // Stake every pubkey above the full_node MIN_STAKE (2000) so all three are
        // claimants in the capability snapshot. The light hub is a claimant that
        // cannot answer, which is exactly the case the proof must catch.
        for (let i = 0; i < identities.length; i++) {
            // Idempotent on a non-reset chain: a pubkey already staked (e.g. from a
            // prior run) is already a full_node claimant; STAKE v1 would be rejected
            // "SIGNING_PUBKEY already in use", so skip it.
            const existing = await internalIdxQuery(
                `SELECT COUNT(*) AS n FROM stakes s
                   LEFT JOIN index_statuses ist ON ist.id = s.status_id
                   LEFT JOIN index_pubkeys ip   ON ip.id  = s.signing_pubkey_id
                  WHERE ist.status = 'valid' AND LOWER(ip.pubkey) = ?
                    AND (s.deactivation_block IS NULL OR s.deactivation_block = 0)`,
                [identities[i].pubkeyHex.toLowerCase()]
            )
            if (existing && Number(existing[0].n) > 0) {
                console.log('stake ' + i + ' (' + identities[i].pubkeyHex.slice(0, 16) + '...) already present, skipping')
                continue
            }
            const addr = await cryptoHelper.getNewFundedAddress('np-staker-' + i, COIN, NETWORK, null, 'legacy', 0, 0.02)
            await internalSettleStack()
            await gasHelper.ensureGasBalance(addr, '3000')
            await internalSettleStack()
            const res = await stakeHelper.sendStakeV1(addr, '2500.00000000',
                identities[i].pubkeyHex, identities[i].privkeyHex)
            assert.strictEqual(res.stake.status, 'valid', 'stake ' + i + ' should be valid')
        }
        await regtestMinerConnector.generateBlocks(7)   // activation window
    await internalSettleStack()
}

async function configureNodeProofPublisher() {
    // Fund a publisher and wire it as the NODEPROOF verdict broadcaster (only
        // the elected leader invokes it per epoch, so one shared address is fine).
        const publisherAddr = await cryptoHelper.getNewFundedAddress('np-publisher', COIN, NETWORK, null, 'legacy', 0, 0.02)
        await regtestMinerConnector.generateBlocks(2)
        await internalSettleStack()
        mvh.setNodeProofBroadcastHook(async (wirePayload) => {
            const txHash = await transactionHelper.createAndSendTransaction(publisherAddr, wirePayload)
            return { txid: txHash }
    })
}

async function setupNodeProof() {
    if (!requireFederationEnv(this)) return
    if (!COIN_RPC) {
        console.warn('SKIP: FULLNODE_BTC_RPC_URL not set (regtest bitcoind RPC endpoint required)')
        this.skip()
        return
    }
    await assertCleanValidatorSet(indexerDatabase)
    await startNodeProofHubs()
    await stakeNodeProofClaimants()
    await configureNodeProofPublisher()
}

// Hub output and spend artifacts are captured before the hubs stop, so a missed
// verdict can be diagnosed from the leg's own log directory.
async function teardownNodeProof() {
    if (mvh && legPaths) drill.captureHubArtifacts(fullNodeEngines(), legPaths)
    if (mvh) {
        await mvh.stop()
        await mvh.dropDatabases()
    }
    if (consoleTee) consoleTee.stop()
    consoleTee = null
}

async function verifiesFullValidators() {
        // Cross an epoch boundary; the engines poll the tip, answer, sign, and the
        // leader publishes a NODEPROOF verdict that the indexer records.
        await regtestMinerConnector.generateBlocks(6)

        // Each verdict verifies the epoch's leader-proposed PASS list; leadership
        // rotates per epoch, so both full hubs become verified across consecutive
        // epochs. Poll (mining to advance epochs) until BOTH are present, rather
        // than asserting on the first verdict, which may carry only one.
        const wantFull = fullPubkeys.map(p => p.toLowerCase())
        const sql = `SELECT ip.pubkey AS pubkey
                       FROM full_node_verifications fv
                       JOIN index_pubkeys ip ON ip.id = fv.signing_pubkey_id
                      WHERE fv.passed = 1`
        let verified = new Set()
        const deadline = Date.now() + 240000
        while (Date.now() < deadline) {
            const rows = await internalIdxQuery(sql, [])
            verified = new Set(rows.map(r => String(r.pubkey).toLowerCase()))
            if (wantFull.every(pk => verified.has(pk))) break
            await regtestMinerConnector.generateBlocks(1)   // advance the tip so the engine ticks
            await new Promise(r => setTimeout(r, 2000))
        }

        for (const pk of wantFull) {
            assert(verified.has(pk), 'FULL validator should be verified: ' + pk.slice(0, 16) + '...')
        }
        assert(!verified.has(lightPubkey.toLowerCase()),
            'LIGHT validator (no coin node) must NOT be verified')
}

// A second passing epoch exists only once the tip crosses the next epoch boundary,
// which is a whole interval past the first; mine that distance in one step.
async function mineToNextEpoch() {
    const rows = await internalIdxQuery(
        'SELECT MAX(epoch_height) AS epoch FROM full_node_verifications WHERE passed = 1', [])
    const last = rows && rows[0] && rows[0].epoch !== null ? Number(rows[0].epoch) : null
    const blocks = blocksToNextEpoch(Number(await nodeConnector.getBlockCount()), last)
    if (blocks > 0) await regtestMinerConnector.generateBlocks(blocks)
}

async function passingEpochsByPubkey() {
    const rows = await internalIdxQuery(`SELECT ip.pubkey AS pubkey, COUNT(DISTINCT fv.epoch_height) AS epochs
                       FROM full_node_verifications fv
                       JOIN index_pubkeys ip ON ip.id = fv.signing_pubkey_id
                      WHERE fv.passed = 1
                      GROUP BY ip.pubkey`, [])
    return new Map(rows.map(r => [String(r.pubkey).toLowerCase(), Number(r.epochs)]))
}

async function verdictLanded(epoch) {
    const rows = await internalIdxQuery(
        'SELECT COUNT(*) AS n FROM full_node_verifications WHERE epoch_height = ? AND passed = 1', [epoch])
    return Number(rows[0].n) > 0
}

// One epoch: mine to the boundary, wait (mining nothing) for the hubs to open the
// challenge, then mine one block at a time inside the accept window until the
// verdict lands. Racing past the window strands the verdict.
async function driveOneEpoch() {
    const engines = fullNodeEngines()
    const before = drill.newestRoundEpoch(engines)
    await mineToNextEpoch()
    const epoch = await drill.waitWithoutMining(() => {
        const newest = drill.newestRoundEpoch(engines)
        return newest !== null && (before === null || newest > before) ? newest : null
    }, { timeoutMs: 60000, pollMs: 1000 })
    if (epoch === null) return
    const budget = drill.verdictMineBudget(
        drill.resolveAcceptWindow(engines, FULLNODE_CFG.VERDICT_ACCEPT_WINDOW_BLOCKS))
    await drill.mineUntilVerdict({
        budget,
        mineOne: () => regtestMinerConnector.generateBlocks(1),
        verdictLanded: () => verdictLanded(epoch),
        settle: () => new Promise(r => setTimeout(r, 2000)),
    })
}

async function accruesFullHubVerdicts() {
        // Reward-only model: there is NO slashing. The full-node reward tranche is
        // gated on a PARTICIPATION RATE over a trailing window (db.getFullNodeParticipation
        // -> price/index.js). The LIGHT validator never answers, so it accrues ZERO passing
        // full_node_verifications, giving it a pass-rate of 0 and earning no tranche (never
        // penalised). The honest FULL hubs answer across epochs and accumulate
        // DISTINCT-epoch passes for a positive pass-rate. Mine across several epochs and
        // assert that participation gap directly (the input the reward gate reads).
        const wantFull = fullPubkeys.map(p => p.toLowerCase())
        let byPubkey = new Map()
        const deadline = Date.now() + 240000
        while (Date.now() < deadline) {
            byPubkey = await passingEpochsByPubkey()
            if (wantFull.every(pk => (byPubkey.get(pk) || 0) >= 2)) break
            await driveOneEpoch()
        }
        byPubkey = await passingEpochsByPubkey()
        for (const pk of wantFull) {
            assert((byPubkey.get(pk) || 0) >= 2,
                'FULL validator should accrue ≥2 passing epochs (positive pass-rate): ' + pk.slice(0, 16) + '...')
        }
        assert(!byPubkey.has(lightPubkey.toLowerCase()),
            'LIGHT validator (never answers) must accrue NO passing verdicts, earning no full-node tranche')
}

describe('Federation: full-node tier (NODEPROOF) possession proof', function () {
    // 3 hubs x (start + DB) + staking + activation + epoch mining + sign round
    // + on-chain verdict + indexer processing.
    this.timeout(12 * 60 * 1000)
    before(setupNodeProof)
    after(teardownNodeProof)
    it('verifies the FULL validators and excludes the LIGHT one', verifiesFullValidators)
    it('accrues passing verdicts for the FULL hubs while the LIGHT one earns none', accruesFullHubVerdicts)
})
