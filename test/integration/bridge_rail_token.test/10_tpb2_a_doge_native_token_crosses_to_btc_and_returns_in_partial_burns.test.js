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
 **********************************************************************
 *
 * Token TPB2: the mirror image of TPB1. A token NATIVE TO DOGE crosses to BTC with a v3
 * lock and comes home in two partial v4 burns (3, then 1) by a BTC holder that received
 * it by AIRDROP. It runs last in the drive, after TPB1.
 *
 * Steps: ISSUE a fresh tick on DOGE, opt it in with ISSUE format 7 BRIDGE_CHAINS=BTC, v3
 * lock 30 from DOGE to a fresh operator-held BTC address, wait for BTC to create the DOGE
 * root and the DOGE.<TICK> child and credit 30, AIRDROP 10 to three fresh BTC addresses
 * (the first funded with BTC for its fees before the LIST), then burn 3 and 1 from that
 * first recipient to one fresh DOGE address. Every reading is an exact delta from the
 * readings taken just before the first burn; the hub entry is invariant[TICK].BTC and the
 * escrow is ADDRESS.BRIDGE_BTC on DOGE.
 *
 * WHY THIS IS DRIVABLE, from the code: the indexer's v3/v4/v5 paths are chain-agnostic
 * (xchain-indexer src/actions/xbridge/lock_burn.js, consensus/bridge_settle/leg_effects.js,
 * consensus/bridge_checkpoint_check/origin.js); the hub polls every ALLOWED chain and stamps
 * a DOGE-sourced lock one below a finalized DOGE checkpoint (xchain-hub
 * src/cross_chain/bridge/proof_ready_snapshot.js anchorProofReadySnapshot); the venue
 * checkpoints BTC and DOGE from boot (helpers/bridge_rail_venue/environment.js
 * venueCheckpointEnv) and restarts the BTC indexers with the DOGE proof endpoint before any
 * DOGE->BTC in leg (venue_lifecycle.js wireBtcIndexerProofs); list_share AT5 is the
 * precedent DOGE->BTC lock on this venue shape. The token support's pickFreeTick,
 * tokenSnapshot and waitForFinalizedPolicy read BTC-origin spellings only, so this part
 * carries DOGE-origin mirrors of those three and reuses everything else.
 *
 ********************************************************************/

'use strict';

const {
    assert,
    chainRail,
    cryptoHelper,
    issueHelper,
    lockWireV3,
    burnWireV4,
    optInWire,
    classifyInvariant,
    escrowOf,
    DECIMALS,
    MINT,
    TOKEN_DRIVE,
    state,
    btcAction,
    dogeAction,
    fundBtc,
    fundDoge,
    rowsLike,
    settleLeg,
    mineBtcBlocks,
    needsFederation,
    bridgeRailSuite,
} = require('./support');
const { expectedInvariantReading } = require('../../helpers/bridgeRailVenue');
const { expandPolicyTickCandidates } = require('../../helpers/rail_preflight/policy_at2_at4');

const GROUP = 'token TPB2: a DOGE-native token crosses to BTC and an airdrop recipient returns it in partial burns';
const CANDIDATES = ['TPBA', 'TPBB', 'TPBC', 'TPBD'];
const LOCK = 30;
const EACH = 10;
const BURN_A = 3;
const BURN_B = 1;
const FINALIZE_MS = 30 * 60 * 1000;
const SETTLE_MS = 75 * 60 * 1000;
const INVARIANT_SETTLE_MS = 2 * 60 * 1000;
const MIRROR_REFRESH_MS = 30 * 1000;

function P() {
    state.tokens.tpb2 = state.tokens.tpb2 || {};
    return state.tokens.tpb2;
}

// The DOGE-origin spelling of the support's pickFreeTick: free natively on DOGE and as a
// copy on BTC, the spec's name first and the expanded spellings after it.
async function pickFreeDogeTick(candidates) {
    for (const cand of expandPolicyTickCandidates(candidates)) {
        const onDoge = await state.venue.hasTokenRow('DOGE', cand);
        const onBtc = await state.venue.hasTokenRow('BTC', 'DOGE.' + cand);
        if (!onDoge && !onBtc) return cand;
        state.evidence['tpb2_tick_skipped_' + cand] = { onDoge, onBtc };
    }
    return null;
}

// The DOGE-origin tokenSnapshot: DOGE escrow for BTC, the BTC copy's supply, and one BTC
// address's balance of the copy.
async function dogeTokenSnapshot(label, tick, btcRecord) {
    const copy = 'DOGE.' + tick;
    const snap = {
        doge: await state.venue.bridgeBalances('DOGE', tick),
        btc: await state.venue.bridgeBalances('BTC', copy),
        holder: btcRecord ? Number(await state.venue.addressBalance('BTC', btcRecord.address, copy)) : null,
    };
    snap.escrow = Number(escrowOf(snap.doge, 'BTC') || 0);
    snap.supply = Number((snap.btc && snap.btc.supply) || 0);
    state.evidence['snapshot_tpb2_' + label] = snap;
    return snap;
}

// The DOGE-origin waitForFinalizedPolicy (the support's reads origin_chain='BTC' only).
async function waitForFinalizedDogePolicy(tick, seq) {
    let found = null;
    await state.venue.waitUntil('a finalized DOGE-origin policy snapshot for ' + tick + ' at seq >= ' + seq, async () => {
        for (const hub of state.venue.hubs) {
            const rows = await state.venue.queryHubDb(hub.dbName,
                "SELECT snapshot_id, policy_seq, snapshot_block, effective_time FROM policy_snapshots " +
                "WHERE origin_chain='DOGE' AND tick=? AND status='finalized' AND policy_seq>=? " +
                'ORDER BY policy_seq DESC LIMIT 1', [String(tick), Number(seq)]);
            if (rows.length) { found = rows[0]; return true; }
        }
        return false;
    }, { timeoutMs: 30 * 60 * 1000, everyMs: 3000 });
    return found;
}

// Mine DOGE blocks through the DOGE rail's miner, as list_share AT5 does, and hold until
// the venue DOGE indexer has parsed them.
async function mineDogeBlocks(count, what) {
    await chainRail.withRail(state.dogeRail, () => regtestMinerConnector.generateBlocks(count));
    const tip = Number(await chainRail.withRail(state.dogeRail, () => nodeConnector.getBlockCount()));
    await state.venue.waitForVenueTip('DOGE', tip, what, { timeoutMs: 180000, everyMs: 2000 });
    return tip;
}

// list_share AT5, the one DOGE->BTC precedent on this venue, keeps the BTC venue
// indexers' hub mirror re-paging every 30 s while it waits for a BTC apply; the same
// keepalive is held here around every BTC-bound wait.
async function withBtcMirrorKeepalive(fn) {
    const drop = () => {
        for (const ix of (state.venue.btcVenue && state.venue.btcVenue.indexers) || []) {
            if (ix.mirrorProxy && typeof ix.mirrorProxy.dropSockets === 'function') ix.mirrorProxy.dropSockets();
        }
    };
    const timer = setInterval(drop, MIRROR_REFRESH_MS);
    try {
        drop();
        return await fn();
    } finally { clearInterval(timer); }
}

// Hold the federation to the drive's pinned depths, then until no leg of the native tick
// or its BTC copy is unsettled.
async function settleTick(tick) {
    const want = TOKEN_DRIVE.confirmations;
    const have = state.venue.confirmations || {};
    const drift = Object.keys(want).filter((c) => Number(have[c]) !== Number(want[c]));
    if (drift.length) await state.venue.rewireHubs(want);
    for (const t of [tick, 'DOGE.' + tick]) {
        const settled = await state.venue.waitForRailSettled(t, { timeoutMs: SETTLE_MS });
        assert.ok(settled, 'the rail never settled for ' + t + ' before TPB2 took its readings. Outstanding: ' +
            JSON.stringify(state.venue['_lastSettlePoll']) + '\n' + state.venue.indexerTails(40));
    }
    return { repinned: drift };
}

// The hub's BTC entry for the native tick, polled until nothing is in flight and the
// delta equals the measured non-bridge term on the DOGE escrow.
async function settledInvariant(tick, nonBridge) {
    let entry = null;
    await state.venue.waitUntil('the hub invariant for ' + tick + ' (copy on BTC) to settle with nothing in flight', async () => {
        const inv = await state.venue.bridgeInvariant(tick);
        entry = inv && inv[tick] && inv[tick].BTC;
        return String(entry && entry.in_flight) === '0' && expectedInvariantReading(entry, nonBridge).ok;
    }, { timeoutMs: INVARIANT_SETTLE_MS, everyMs: 3000 });
    return entry;
}

// Every quantity TPB2 asserts on, off the venue ledgers and hub 0.
async function readings(tag, tick, recipient, dogeDest) {
    const snap = await dogeTokenSnapshot(tag, tick, recipient);
    const nonBridge = (await state.venue.escrowNonBridgeCredits('DOGE', 'BRIDGE_BTC', tick)).net;
    const invariant = await settledInvariant(tick, nonBridge);
    return {
        at: new Date().toISOString(),
        dogeDest: Number(await state.venue.addressBalance('DOGE', dogeDest, tick)),
        recipient: snap.holder,
        escrow: snap.escrow,
        btcSupply: snap.supply,
        nonBridge: Number(nonBridge),
        invariant: invariant,
    };
}

// One v4 burn of the copy on BTC, then its finalized row (matched by destination, amount,
// tick and never an earlier id) and its DOGE settlement.
async function burnAndSettle(tag, recipient, tick, dogeDest, amount, excludeIds) {
    const copy = 'DOGE.' + tick;
    await state.venue.refreshVenuePrices();
    const tBroadcast = Date.now();
    const burn = await btcAction(recipient, burnWireV4(copy, dogeDest, amount, 'token TPB2 ' + tag), 'xbridges');
    assert.strictEqual(burn.status, 'valid', 'TPB2 ' + tag + ': the v4 burn of ' + amount + ' ' + copy + ' graded ' + burn.status);
    await mineBtcBlocks(1, 'the TPB2 burn ' + tag + ' reaching bridge depth');
    const leg = await settleLeg('the TPB2 burn ' + tag,
        (r) => String(r.src_chain) === 'BTC' && String(r.dest_chain) === 'DOGE' &&
               String(r.dest_address) === dogeDest && String(r.tick) === copy &&
               Number(r.amount) === amount && !excludeIds.includes(String(r.transfer_id)),
        'DOGE', { finalizeMs: FINALIZE_MS });
    // The source leg must finalize exactly once.
    const dupes = (await state.venue.duplicateSourceTransfers()).filter((g) =>
        String(g.srcChain) === String(leg.row.src_chain) && String(g.actionIndex) === String(leg.row.src_action_index));
    assert.deepStrictEqual(dupes, [], 'TPB2 ' + tag + ': the burn at BTC:' + leg.row.src_action_index +
        ' finalized as more than one transfer: ' + JSON.stringify(dupes));
    return { tx: burn.tx, transferId: leg.transfer.transferId, srcActionIndex: String(leg.row.src_action_index),
        finalizedOn: leg.row.finalizedOn, appliedBlock: leg.transfer.appliedBlock,
        broadcastToAppliedS: Math.round((Date.now() - tBroadcast) / 1000) };
}

// Assert one burn's exact deltas and the hub invariant after it.
function assertStep(tag, prev, now, amount, wantDest, wantRecipient) {
    // The DOGE address holds the running total and gained exactly this burn.
    assert.strictEqual(now.dogeDest, wantDest, 'TPB2 ' + tag + ': the DOGE address holds ' + now.dogeDest + ' and not ' + wantDest);
    assert.strictEqual(now.dogeDest - prev.dogeDest, amount, 'TPB2 ' + tag + ': the DOGE address gained ' + (now.dogeDest - prev.dogeDest));
    // The BTC copy supply and the DOGE escrow each fell by exactly the burn.
    assert.strictEqual(prev.btcSupply - now.btcSupply, amount,
        'TPB2 ' + tag + ': the BTC copy supply moved ' + prev.btcSupply + ' -> ' + now.btcSupply);
    assert.strictEqual(prev.escrow - now.escrow, amount,
        'TPB2 ' + tag + ': the DOGE escrow for BTC moved ' + prev.escrow + ' -> ' + now.escrow);
    // The recipient keeps exactly what it has not burned yet.
    assert.strictEqual(now.recipient, wantRecipient, 'TPB2 ' + tag + ': the recipient holds ' + now.recipient + ' and not ' + wantRecipient);
    // No stray credit reached the escrow, and what remains is fully backed by the copy supply.
    assert.strictEqual(now.nonBridge, prev.nonBridge, 'TPB2 ' + tag + ': the escrow non-bridge term moved ' + prev.nonBridge + ' -> ' + now.nonBridge);
    assert.strictEqual(now.escrow - now.nonBridge, now.btcSupply,
        'TPB2 ' + tag + ': escrow ' + now.escrow + ' less non-bridge ' + now.nonBridge + ' is not the BTC supply ' + now.btcSupply);
    // Nothing is in flight and the hub delta did not move.
    assert.strictEqual(String(now.invariant.in_flight), '0', 'TPB2 ' + tag + ': in_flight reads ' + JSON.stringify(now.invariant));
    assert.strictEqual(classifyInvariant(now.invariant).delta, classifyInvariant(prev.invariant).delta,
        'TPB2 ' + tag + ': the hub delta moved ' + prev.invariant.delta + ' -> ' + now.invariant.delta);
}

bridgeRailSuite(GROUP, function () {
    it('token TPB2: issues a fresh token on DOGE and opts it in to BTC with ISSUE format 7 BRIDGE_CHAINS=BTC', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB2 issue')) return;
        assert.ok(state.baseline, 'the arming case must have run');
        const R = P();
        R.tick = await pickFreeDogeTick(CANDIDATES);
        assert.ok(R.tick, 'no free DOGE-native tick among ' + CANDIDATES.join(', ') + ' and their expansions');
        R.copy = 'DOGE.' + R.tick;
        const ev = state.evidence.tpb2 = { tick: R.tick, copy: R.copy };
        ev.bridgeRoleBtcForDoge = await state.venue.roleAddress('BTC', 'BRIDGE_DOGE');
        ev.bridgeRoleDogeForBtc = await state.venue.roleAddress('DOGE', 'BRIDGE_BTC');
        assert.ok(ev.bridgeRoleBtcForDoge && ev.bridgeRoleDogeForBtc, 'a bridge role address is unresolved: ' + JSON.stringify(ev));

        R.issuer = await fundDoge('TOKEN.TPB2.ISSUER', 20);
        ev.issuer = R.issuer.address;
        const issue = await dogeAction(R.issuer, () => issueHelper.sendIssueV0Raw(
            R.issuer, R.tick, 1000000, 1000000, DECIMALS, 'token TPB2', MINT), 'issues');
        ev.issue = { tx: issue.tx, status: issue.status };
        assert.strictEqual(issue.status, 'valid', 'ISSUE ' + R.tick + ' on DOGE graded ' + issue.status);
        const optIn = await dogeAction(R.issuer, optInWire(R.tick, 'BTC', '', '', 'token TPB2 opt-in'), 'issues');
        ev.optIn = { tx: optIn.tx, status: optIn.status };
        assert.strictEqual(optIn.status, 'valid', 'ISSUE|7 ' + R.tick + ' BRIDGE_CHAINS=BTC graded ' + optIn.status);
        // The DOGE row is the issuer's, opted in to BTC only, and the issuer holds the mint.
        const row = await state.venue.tokenParameters('DOGE', R.tick);
        assert.ok(row && row.ownerAddress === R.issuer.address, 'the DOGE row is not owned by the issuer');
        assert.strictEqual(String(row.params.bridge_chains), 'BTC', 'the DOGE row reads bridge_chains ' + row.params.bridge_chains);
        assert.strictEqual(Number(await state.venue.addressBalance('DOGE', R.issuer.address, R.tick)), MINT,
            'the issuer does not hold the minted ' + MINT + ' ' + R.tick);
        R.issued = true;
    });
});

bridgeRailSuite(GROUP, function () {
    it('token TPB2: a v3 lock of ' + LOCK + ' from DOGE credits a BTC holder, creating the DOGE root and DOGE.<tick> child on BTC', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB2 lock')) return;
        const R = P(), ev = state.evidence.tpb2;
        assert.ok(R.issued, 'the TPB2 issue half must have run');
        R.holder = await fundBtc('TOKEN.TPB2.HOLDER');
        ev.holder = R.holder.address;
        ev.btcRootBefore = (await rowsLike('BTC', 'DOGE')).map((r) => r.tick);
        assert.strictEqual(await state.venue.hasTokenRow('BTC', R.copy), false, 'BTC already holds ' + R.copy + ' before the TPB2 lock');
        const before = await dogeTokenSnapshot('before_lock', R.tick, R.holder);

        const lock = await dogeAction(R.issuer, lockWireV3(R.tick, 'BTC', R.holder.address, LOCK, 'token TPB2'), 'xbridges');
        ev.lock = { tx: lock.tx, status: lock.status, actionIndex: lock.actionIndex };
        assert.strictEqual(lock.status, 'valid', 'the v3 lock of ' + LOCK + ' ' + R.tick + ' on DOGE graded ' + lock.status);
        const locked = await dogeTokenSnapshot('after_lock_graded', R.tick, null);
        assert.strictEqual(locked.escrow - before.escrow, LOCK, 'the DOGE escrow for BTC did not gain exactly ' + LOCK + ': ' + JSON.stringify(locked.doge));
        await mineDogeBlocks(Number(state.venue.confirmations.DOGE || 1) + 2, 'the TPB2 lock reaching bridge depth');
        ev.policy = await waitForFinalizedDogePolicy(R.tick, 1);

        // A hub holds a DOGE-sourced lock until a finalized DOGE checkpoint covers it, so a
        // timeout here with "no finalized DOGE checkpoint at or above the source block" in
        // the hub tails is the venue's DOGE checkpoint engine, not the bridge.
        const leg = await withBtcMirrorKeepalive(() => settleLeg('the TPB2 lock',
            (r) => String(r.src_chain) === 'DOGE' && String(r.dest_chain) === 'BTC' &&
                   String(r.dest_address) === R.holder.address && String(r.tick) === R.tick &&
                   Number(r.amount) === LOCK, 'BTC', { finalizeMs: FINALIZE_MS }));
        ev.lockTransfer = leg.transfer;
        assert.strictEqual(leg.transfer.decimals, String(DECIMALS), 'the signed record carries decimals ' + leg.transfer.decimals);

        // BTC now holds the DOGE root and the copy, both owned by its bridge role, at the origin's decimals.
        const rootTick = ((await rowsLike('BTC', 'DOGE'))[0] || {}).tick || 'DOGE';
        const root = await state.venue.tokenParameters('BTC', rootTick);
        const child = await state.venue.tokenParameters('BTC', R.copy);
        ev.btcRoot = root;
        ev.btcChild = child;
        assert.ok(root, 'BTC holds no DOGE root row after the in leg');
        assert.ok(child, 'BTC holds no ' + R.copy + ' row after the in leg');
        assert.strictEqual(root.ownerAddress, ev.bridgeRoleBtcForDoge, 'the DOGE root on BTC is owned by ' + root.ownerAddress);
        assert.strictEqual(child.ownerAddress, ev.bridgeRoleBtcForDoge, R.copy + ' on BTC is owned by ' + child.ownerAddress);
        assert.strictEqual(String(child.params.decimals), String(DECIMALS), R.copy + ' decimals ' + child.params.decimals);
        // The holder, the copy supply and the escrow each moved by exactly the lock.
        const credited = await dogeTokenSnapshot('after_credit', R.tick, R.holder);
        assert.strictEqual(credited.holder, LOCK, R.holder.address + ' holds ' + credited.holder + ' ' + R.copy);
        assert.strictEqual(credited.supply, LOCK, R.copy + ' supply on BTC reads ' + credited.supply);
        assert.strictEqual(credited.escrow - before.escrow, LOCK, 'the DOGE escrow moved ' + before.escrow + ' -> ' + credited.escrow);
        R.credited = true;
    });
});

bridgeRailSuite(GROUP, function () {
    it('token TPB2: the BTC holder airdrops ' + EACH + ' of the copy to three fresh BTC addresses', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB2 airdrop')) return;
        const R = P(), ev = state.evidence.tpb2;
        assert.ok(R.credited, 'the TPB2 lock half must have run');
        // The first recipient pays its own burn fees, so it is funded before the LIST names it.
        R.r1 = await fundBtc('TOKEN.TPB2.R1');
        const others = [
            await cryptoHelper.getNewAddress('TOKEN.TPB2.R2', 'bitcoin', NETWORK, null, 'legacy', 0),
            await cryptoHelper.getNewAddress('TOKEN.TPB2.R3', 'bitcoin', NETWORK, null, 'legacy', 0),
        ];
        const recipients = [R.r1.address].concat(others.map((o) => o.address));
        ev.recipients = recipients;
        const list = await btcAction(R.holder, 'LIST|0|2||' + recipients.join('|'), 'lists');
        assert.strictEqual(list.status, 'valid', 'the recipient LIST graded ' + list.status);
        const airdrop = await btcAction(R.holder, 'AIRDROP|0|' + R.copy + '|' + EACH + '|' + list.actionIndex + '|', 'airdrops');
        ev.airdrop = { list: list.actionIndex, tx: airdrop.tx, status: airdrop.status };
        assert.strictEqual(airdrop.status, 'valid', 'the AIRDROP of ' + EACH + ' ' + R.copy + ' graded ' + airdrop.status);
        // Every recipient holds exactly its share of the airdrop.
        const landed = {};
        for (const a of recipients) landed[a] = Number(await state.venue.addressBalance('BTC', a, R.copy));
        ev.landed = landed;
        for (const a of recipients) assert.strictEqual(landed[a], EACH, a + ' holds ' + landed[a] + ' ' + R.copy + ' and not ' + EACH);
        R.airdropped = true;
    });
});

bridgeRailSuite(GROUP, function () {
    it('token TPB2: the airdrop recipient burns ' + BURN_A + ' then ' + BURN_B + ' back to one fresh DOGE address, each released exactly', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB2 burns')) return;
        const R = P(), ev = state.evidence.tpb2;
        assert.ok(R.airdropped, 'the TPB2 airdrop half must have run');
        R.dogeDest = await chainRail.withRail(state.dogeRail,
            () => cryptoHelper.getNewAddress('TOKEN.TPB2.DOGEDEST', 'dogecoin', NETWORK, null, 'legacy', 0));
        ev.dogeDest = R.dogeDest.address;
        ev.settle = await settleTick(R.tick);

        // The starting point: the full airdrop and an empty DOGE address.
        const before = await readings('before', R.tick, R.r1, R.dogeDest.address);
        ev.before = before;
        assert.strictEqual(before.recipient, EACH, 'the recipient holds ' + before.recipient + ' and not its airdrop of ' + EACH);
        assert.strictEqual(before.dogeDest, 0, 'the fresh DOGE address already holds ' + before.dogeDest);

        ev.burnA = await burnAndSettle('a', R.r1, R.tick, R.dogeDest.address, BURN_A, []);
        const afterA = await readings('after_a', R.tick, R.r1, R.dogeDest.address);
        ev.afterA = afterA;
        assertStep('a', before, afterA, BURN_A, BURN_A, EACH - BURN_A);

        ev.burnB = await burnAndSettle('b', R.r1, R.tick, R.dogeDest.address, BURN_B, [ev.burnA.transferId]);
        const afterB = await readings('after_b', R.tick, R.r1, R.dogeDest.address);
        ev.afterB = afterB;
        assertStep('b', afterA, afterB, BURN_B, BURN_A + BURN_B, EACH - BURN_A - BURN_B);
        assert.notStrictEqual(ev.burnB.transferId, ev.burnA.transferId, 'burn b matched burn a\'s transfer');
    });
});
