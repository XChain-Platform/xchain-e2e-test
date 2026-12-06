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
 * L2 integration: STAKE_WEIGHTED_QUORUM (WI-1) for the oracle_publish
 * capability: state-checkpoint finalization (Suite A5 of the regtest e2e plan).
 *
 * The weighted twin of multiHubStateAnchor.integration.test.js, restricted to the
 * checkpoint round (StateCheckpointEngine: XCHK_SIGN_REQ -> XCHK_SIGN ->
 * XCHK_FINALIZED). Drives the REAL round over live P2P with a SOURCE-keyed weight
 * snapshot, proving the WI-1 thesis for oracle_publish:
 *
 *   - NEGATIVE: 3 live small-stake hubs (a COUNT majority, would meet 2f+1) hold
 *     only 3000/10000 stake; a whale source sits in the snapshot (counts toward S)
 *     but is OFFLINE. The 3 live hubs co-sign, the weighted tally
 *     (3·3000 = 9000 !> 2·10000 = 20000) refuses -> NO checkpoint finalizes on any hub.
 *     This is the regression the old count rule would have missed.
 *   - POSITIVE: the whale is online (4th hub) -> the weighted quorum is reached ->
 *     the identical 3+-signed checkpoint lands in EVERY hub's state_checkpoints.
 *
 * Election seam: the cadence leader is pubkeys[snapshot_block % N] over the SORTED
 * oracle_publish set. The offline whale's placeholder pubkey 'ff'*32 is the
 * maximum 32-byte value, so it sorts LAST (index N-1); snapshot_block 100 -> index
 * 100 % 4 = 0 -> always a live hub leads. (Otherwise an offline-leader round would
 * never start, masking the stake test.)
 *
 * Gotcha: StateCheckpointEngine caches this.network at construction (before
 * seedWeightSnapshot sets hub.network), so we set cps.network='regtest' per hub.
 * Without this the engine resolves an unknown network and the weighted gate is OFF.
 *
 * No chain: the indexer view is stubbed (indexerCall -> TIP); disposable Docker
 * MariaDB; skips when neither an env DB nor Docker is available. Runs with regtest
 * activation = 0 (always weighted), no constant edit needed.
 *
 * Spec: the cross-chain quorum security spec §3.7, §10; plan §A5.
 ********************************************************************/

'use strict';

const dotenv = require('dotenv');
dotenv.config({ quiet: true });

const assert = require('assert');
const { MultiValidatorHub, ValidatorIdentity } = require('../helpers/multiValidatorHubHelper');
const { startDisposableHubDb } = require('../helpers/disposableHubDb');
const { seedWeightSnapshot }   = require('../helpers/seededWeightSnapshot');
const { waitForMesh, waitFor } = require('../helpers/consensusWait');
const { matchingCheckpointRounds, checkpointRoundObservation } =
    require('../helpers/weighted_quorum/pending_round');
const swq = require('../../../xchain-hub/src/consensus/stake_weighted_quorum.js');

// A deadline, not a settle: waitForMesh returns on the first fully-peered poll.
const PEER_WAIT_MS = 60_000;
// Observe the collected minority signatures before watching the no-finalization window.
const SIGNATURE_WAIT_MS = 20_000;
const SETTLE_MS    = 6000;
const BLOCK_INDEX  = 100;       // seeded BTC anchor (snapshot + election block); 100 % 4 = 0 -> live leader

// Identical stubbed "indexer" tip on every hub: the checkpoint engine's
// getblockhashes view (network MUST be set, the engine refuses a network-agnostic
// checkpoint).
const TIP = {
    coin: 'BTC', network: 'regtest', block_index: 500, block_time: 1700000000,
    block_hash: 'c0'.repeat(32), ledger_hash: 'a1'.repeat(32),
    actions_hash: 'b2'.repeat(32), contract_hash: 'c3'.repeat(32),
    // SPV Phase 2 (xchain-hub 08228c8): post-flag-day the checkpoint canonical signs
    // the indexer light-client roots; StateCheckpointEngine refuses to finalize without
    // them. regtest's commitment flag-day is genesis, so the stub must carry them.
    state_root: 'd4'.repeat(32), state_root_version: 1,
    block_merkle_root: 'e5'.repeat(32), block_merkle_version: 1
};

// Mirror StateCheckpointEngine.checkpointRootSuffix (post-flag-day SPV root suffix).
const ROOT_SUFFIX = '|' + [TIP.state_root.toLowerCase(), String(TIP.state_root_version),
                           TIP.block_merkle_root.toLowerCase(), String(TIP.block_merkle_version)].join('|');

// Per-hub: pin the snapshot/election block, scope to BTC, stub the indexer view to
// the shared TIP, and (critical) set the engine's cached network so the weighted
// gate is active.
function wireCheckpointEngine(mvh) {
    for (const hub of mvh.hubs) {
        const cps = hub.stateCheckpoints;
        cps.network        = 'regtest';   // engine cached '' at construction (pre-seed)
        cps.chains         = ['BTC'];
        cps.confirmations  = 0;
        cps.indexers.BTC   = { url: 'http://stubbed', key: '' };
        cps.indexerCall   = async () => Object.assign({}, TIP);
    }
}

async function checkpointRows(hub) {
    return hub.db.doQuery(
        'SELECT * FROM state_checkpoints WHERE chain = ? AND network = ? AND block_index = ?',
        ['BTC', 'regtest', TIP.block_index]);
}

function assertMinorityRound(pending) {
    assert.strictEqual(pending.weighted, true, 'the observed round must use stake weighting');
    assert.strictEqual(pending.done, false, 'the minority round must remain unfinished');
    const whale = pending.validators.find((v) => v.pubkey === 'ff'.repeat(32));
    assert.ok(whale, 'the pending snapshot must retain the offline whale');
    assert.strictEqual(whale.weight, '7000', 'the offline whale must retain 7000 weight');
    const total = pending.validators.reduce((sum, validator) => sum + BigInt(validator.weight), 0n);
    assert.strictEqual(total, 10000n, 'the pending snapshot must retain all 10000 weight');
    for (const [pubkey, sig] of pending.signatures) {
        assert.ok(ValidatorIdentity.verify(pending.canonical, sig, pubkey),
            'the pending signature from ' + pubkey + ' must verify');
    }
    assert.strictEqual(swq.meetsStakeThreshold(pending.validators, pending.signatures.keys()), false,
        'the three collected live signatures must remain below the stake threshold');
}

async function assertNoCheckpointForWindow(mvh) {
    const stored = await waitFor(async () => {
        const counts = await Promise.all(mvh.hubs.map(async (hub) => (await checkpointRows(hub)).length));
        return { ok: counts.some((count) => count > 0), counts };
    }, { timeoutMs: SETTLE_MS });
    assert.strictEqual(stored.ok, false,
        'a stake-minority checkpoint appeared during the observation window: ['
        + ((stored.last && stored.last.counts) || []).join(', ') + ']');
}

async function startMinorityFixture(state, context) {
    state.db = await startDisposableHubDb();
    if (!state.db) { console.log('Skipping A5 (negative): no env DB and Docker unavailable'); context.skip(); }
    state.mvh = new MultiValidatorHub({ count: 3, basePort: 33200, startCrossChain: true, startAttestation: false });
    await state.mvh.start();
    await waitForMesh(state.mvh, { timeoutMs: PEER_WAIT_MS });
    const ids = state.mvh.identities;
    state.seed = seedWeightSnapshot(state.mvh, {
        blockIndex: BLOCK_INDEX,
        validators: [
            { pubkey: ids[0].pubkeyHex, source: 'sA',    weight: '1000' },
            { pubkey: ids[1].pubkeyHex, source: 'sB',    weight: '1000' },
            { pubkey: ids[2].pubkeyHex, source: 'sC',    weight: '1000' },
            { pubkey: 'ff'.repeat(32),  source: 'whale', weight: '7000' },
        ],
    });
    wireCheckpointEngine(state.mvh);
}

async function stopMinorityFixture(state) {
    if (state.seed) state.seed.restore();
    if (state.mvh) { await state.mvh.stop(); await state.mvh.dropDatabases(); }
    if (state.db) await state.db.stop();
}

async function assertMinorityCannotFinalize(mvh) {
    const totalWaitMs = SIGNATURE_WAIT_MS + SETTLE_MS;
    for (const hub of mvh.hubs) {
        assert.ok(hub.stateCheckpoints.roundTimeoutMs > totalWaitMs,
            'the round timeout must exceed the full observation window');
    }
    const expectedPubkeys = mvh.identities.map((id) => id.pubkeyHex.toLowerCase()).sort();
    await Promise.all(mvh.hubs.map((hub) => hub.stateCheckpoints.tick()));
    const key = { chain: 'BTC', network: 'regtest', blockIndex: TIP.block_index, snapshotBlock: BLOCK_INDEX };
    const observed = await waitFor(
        () => checkpointRoundObservation(mvh, key, expectedPubkeys),
        { timeoutMs: SIGNATURE_WAIT_MS });
    assert.ok(observed.ok, 'leader did not collect the three live signatures: saw '
        + ((observed.last && observed.last.rounds) || 0) + ' round(s), keys ['
        + ((observed.last && observed.last.keys) || []).join(', ') + ']');
    const round = matchingCheckpointRounds(mvh, key)[0];
    assertMinorityRound(round.pending);
    await assertNoCheckpointForWindow(mvh);
    for (let i = 0; i < mvh.hubs.length; i++) {
        const rows = await checkpointRows(mvh.hubs[i]);
        assert.strictEqual(rows.length, 0,
            'hub ' + i + ' finalized a checkpoint a STAKE minority must never carry (got ' + rows.length + ' rows)');
    }
    assert.strictEqual(mvh.hubs[round.hubIndex].stateCheckpoints.pending.get(round.pending.id), round.pending,
        'the observed minority round must remain pending after the observation window');
    assert.strictEqual(round.pending.done, false, 'the observed minority round must remain unfinished');
}

function describeMinorityCheckpoint() {
    const state = {};
    describe('a stake-minority (count-majority) of live hubs cannot finalize a checkpoint', function () {
        before(async function () {
            await startMinorityFixture(state, this);
        });
        after(async function () {
            await stopMinorityFixture(state);
        });
        it('the 3 live signers are a stake minority: no checkpoint is stored on any hub', async function () {
            await assertMinorityCannotFinalize(state.mvh);
        });
    });
}

describe('MultiValidatorHub: STAKE_WEIGHTED_QUORUM oracle_publish checkpoint (WI-1 Suite A5, L2)', function () {
    this.timeout(240_000);
    describeMinorityCheckpoint();
});

// Run the split parts in this suite's lane; the stubbed lane ignores their directory.
require('./multiHubStateAnchorWeighted.integration.test/02_healthy_weighted_federation.test');
