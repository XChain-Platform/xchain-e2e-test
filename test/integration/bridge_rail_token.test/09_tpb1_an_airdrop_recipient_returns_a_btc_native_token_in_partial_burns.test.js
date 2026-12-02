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
 * Token TPB1: a BTC-native token comes home from DOGE in two separate partial v4 burns
 * (3, then 1) by a holder that received it by AIRDROP and was never a lock destination.
 *
 * It runs after token AT8 and reads AT1's tick and issuer. Steps: v3 lock 30 more of AT1's
 * tick from its BTC issuer to a fresh operator-held DOGE address, wait for the credit,
 * AIRDROP 10 of BTC.<TICK> on DOGE to three fresh DOGE addresses (the first one funded
 * with native DOGE for its fees before the LIST), then burn 3 and 1 from that first
 * recipient to one fresh BTC address. Every reading is an exact delta from the readings
 * taken just before the first burn.
 *
 * The hub invariant is held to the measured non-bridge term on the BTC escrow (zero on a
 * rail where nobody SENT this tick into ADDRESS.BRIDGE_DOGE), in_flight "0", and a delta
 * UNCHANGED across each burn, the way the base drive's PB1 reads it.
 *
 ********************************************************************/

'use strict';

const {
    assert,
    chainRail,
    cryptoHelper,
    lockWireV3,
    burnWireV4,
    classifyInvariant,
    escrowOf,
    TOKEN_DRIVE,
    state,
    btcAction,
    dogeAction,
    fundDoge,
    tokenSnapshot,
    settleLeg,
    mineBtcBlocks,
    needsFederation,
    bridgeRailSuite,
} = require('./support');
const { expectedInvariantReading } = require('../../helpers/bridgeRailVenue');

const GROUP = 'token TPB1: an airdrop recipient returns a BTC-native token from DOGE in partial burns';
const LOCK_MORE = 30;
const EACH = 10;
const BURN_A = 3;
const BURN_B = 1;
const FINALIZE_MS = 30 * 60 * 1000;
const SETTLE_MS = 75 * 60 * 1000;
const INVARIANT_SETTLE_MS = 2 * 60 * 1000;

function P() {
    state.tokens.tpb1 = state.tokens.tpb1 || {};
    return state.tokens.tpb1;
}

// Hold the federation to the drive's own pinned depths, then until no leg of this tick
// (lock legs under the native name, burn legs under the rooted one) is unsettled.
async function settleTick(tick, bridged) {
    const want = TOKEN_DRIVE.confirmations;
    const have = state.venue.confirmations || {};
    const drift = Object.keys(want).filter((c) => Number(have[c]) !== Number(want[c]));
    if (drift.length) await state.venue.rewireHubs(want);
    for (const t of [tick, bridged]) {
        const settled = await state.venue.waitForRailSettled(t, { timeoutMs: SETTLE_MS });
        assert.ok(settled, 'the rail never settled for ' + t + ' before TPB1 took its readings. Outstanding: ' +
            JSON.stringify(state.venue['_lastSettlePoll']) + '\n' + state.venue.indexerTails(40));
    }
    return { repinned: drift };
}

// The hub's DOGE entry for the native tick, polled until nothing is in flight and the
// delta equals the measured non-bridge term (token AT8's poll, held to that term).
async function settledInvariant(tick, nonBridge) {
    let entry = null;
    await state.venue.waitUntil('the hub invariant for ' + tick + ' to settle with nothing in flight', async () => {
        const inv = await state.venue.bridgeInvariant(tick);
        entry = inv && inv[tick] && inv[tick].DOGE;
        return String(entry && entry.in_flight) === '0' && expectedInvariantReading(entry, nonBridge).ok;
    }, { timeoutMs: INVARIANT_SETTLE_MS, everyMs: 3000 });
    return entry;
}

// Every quantity TPB1 asserts on, off the venue ledgers and hub 0.
async function readings(tag, tick, bridged, recipient, btcDest) {
    const snap = await tokenSnapshot('tpb1_' + tag, tick, recipient);
    const nonBridge = (await state.venue.escrowNonBridgeCredits('BTC', 'BRIDGE_DOGE', tick)).net;
    const invariant = await settledInvariant(tick, nonBridge);
    return {
        at: new Date().toISOString(),
        btcDest: Number(await state.venue.addressBalance('BTC', btcDest, tick)),
        recipient: Number(snap.destBridged),
        escrow: snap.escrow,
        dogeSupply: snap.supply,
        nonBridge: Number(nonBridge),
        invariant: invariant,
    };
}

// One v4 burn from the recipient, then its finalized row (matched by destination, amount,
// tick and never an earlier id) and its BTC settlement.
async function burnAndSettle(tag, recipient, bridged, btcDest, amount, excludeIds) {
    await state.venue.refreshVenuePrices();
    const tBroadcast = Date.now();
    const burn = await dogeAction(recipient, burnWireV4(bridged, btcDest, amount, 'token TPB1 ' + tag), 'xbridges');
    assert.strictEqual(burn.status, 'valid', 'TPB1 ' + tag + ': the v4 burn of ' + amount + ' graded ' + burn.status);
    const leg = await settleLeg('the TPB1 burn ' + tag,
        (r) => String(r.src_chain) === 'DOGE' && String(r.dest_chain) === 'BTC' &&
               String(r.dest_address) === btcDest && String(r.tick) === bridged &&
               Number(r.amount) === amount && !excludeIds.includes(String(r.transfer_id)),
        'BTC', { finalizeMs: FINALIZE_MS });
    // The source leg must finalize exactly once.
    const dupes = (await state.venue.duplicateSourceTransfers()).filter((g) =>
        String(g.srcChain) === String(leg.row.src_chain) && String(g.actionIndex) === String(leg.row.src_action_index));
    assert.deepStrictEqual(dupes, [], 'TPB1 ' + tag + ': the burn at DOGE:' + leg.row.src_action_index +
        ' finalized as more than one transfer: ' + JSON.stringify(dupes));
    return { tx: burn.tx, transferId: leg.transfer.transferId, srcActionIndex: String(leg.row.src_action_index),
        finalizedOn: leg.row.finalizedOn, appliedBlock: leg.transfer.appliedBlock,
        broadcastToAppliedS: Math.round((Date.now() - tBroadcast) / 1000) };
}

// Assert one burn's exact deltas and the hub invariant after it.
function assertStep(tag, prev, now, amount, wantDest, wantRecipient) {
    // The BTC address holds the running total and gained exactly this burn.
    assert.strictEqual(now.btcDest, wantDest, 'TPB1 ' + tag + ': the BTC address holds ' + now.btcDest + ' and not ' + wantDest);
    assert.strictEqual(now.btcDest - prev.btcDest, amount, 'TPB1 ' + tag + ': the BTC address gained ' + (now.btcDest - prev.btcDest));
    // The DOGE copy supply and the BTC escrow each fell by exactly the burn.
    assert.strictEqual(prev.dogeSupply - now.dogeSupply, amount,
        'TPB1 ' + tag + ': the DOGE copy supply moved ' + prev.dogeSupply + ' -> ' + now.dogeSupply);
    assert.strictEqual(prev.escrow - now.escrow, amount,
        'TPB1 ' + tag + ': the BTC escrow for DOGE moved ' + prev.escrow + ' -> ' + now.escrow);
    // The recipient keeps exactly what it has not burned yet.
    assert.strictEqual(now.recipient, wantRecipient, 'TPB1 ' + tag + ': the recipient holds ' + now.recipient + ' and not ' + wantRecipient);
    // No stray credit reached the escrow, and what remains is fully backed by the copy supply.
    assert.strictEqual(now.nonBridge, prev.nonBridge, 'TPB1 ' + tag + ': the escrow non-bridge term moved ' + prev.nonBridge + ' -> ' + now.nonBridge);
    assert.strictEqual(now.escrow - now.nonBridge, now.dogeSupply,
        'TPB1 ' + tag + ': escrow ' + now.escrow + ' less non-bridge ' + now.nonBridge + ' is not the DOGE supply ' + now.dogeSupply);
    // Nothing is in flight and the hub delta did not move.
    assert.strictEqual(String(now.invariant.in_flight), '0', 'TPB1 ' + tag + ': in_flight reads ' + JSON.stringify(now.invariant));
    assert.strictEqual(classifyInvariant(now.invariant).delta, classifyInvariant(prev.invariant).delta,
        'TPB1 ' + tag + ': the hub delta moved ' + prev.invariant.delta + ' -> ' + now.invariant.delta);
}

bridgeRailSuite(GROUP, function () {
    it('token TPB1: locks ' + LOCK_MORE + ' more of the AT1 tick to a DOGE holder and airdrops ' + EACH + ' of the copy to three fresh DOGE addresses', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB1 lock and airdrop')) return;
        const T = state.tokens, R = P();
        assert.ok(state.evidence.at1_dogeChild && T.tick && T.issuer, 'TPB1 reuses AT1\'s tick and issuer, so AT1 must have run');
        const ev = state.evidence.tpb1 = { tick: T.tick, bridged: T.bridged };

        // The AT1 issuer must still hold enough of the tick to lock the extra amount.
        const held = Number(await state.venue.addressBalance('BTC', T.issuer.address, T.tick));
        ev.issuerBefore = held;
        assert.ok(held >= LOCK_MORE, 'the AT1 issuer holds ' + held + ' ' + T.tick + ', short of the ' + LOCK_MORE + ' TPB1 locks');

        R.holder = await fundDoge('TOKEN.TPB1.HOLDER', 10);
        ev.holder = R.holder.address;
        const before = await tokenSnapshot('tpb1_before_lock', T.tick, R.holder);
        const lock = await btcAction(T.issuer, lockWireV3(T.tick, 'DOGE', R.holder.address, LOCK_MORE, 'token TPB1'), 'xbridges');
        ev.lock = { tx: lock.tx, status: lock.status, actionIndex: lock.actionIndex };
        assert.strictEqual(lock.status, 'valid', 'the v3 lock of ' + LOCK_MORE + ' ' + T.tick + ' graded ' + lock.status);
        await mineBtcBlocks(1, 'the TPB1 lock reaching bridge depth');
        const leg = await settleLeg('the TPB1 lock',
            (r) => String(r.src_chain) === 'BTC' && String(r.dest_chain) === 'DOGE' &&
                   String(r.dest_address) === R.holder.address && String(r.tick) === T.tick &&
                   Number(r.amount) === LOCK_MORE, 'DOGE');
        ev.lockTransfer = leg.transfer;
        // The lock credits the holder, the escrow and the copy supply by exactly the amount.
        const credited = await tokenSnapshot('tpb1_after_lock', T.tick, R.holder);
        assert.strictEqual(Number(credited.destBridged), LOCK_MORE, R.holder.address + ' holds ' + credited.destBridged + ' ' + T.bridged);
        assert.strictEqual(credited.escrow - before.escrow, LOCK_MORE, 'the BTC escrow for DOGE moved ' + before.escrow + ' -> ' + credited.escrow);
        assert.strictEqual(credited.supply - before.supply, LOCK_MORE, 'the DOGE copy supply moved ' + before.supply + ' -> ' + credited.supply);

        // The first recipient pays its own burn fees, so it is funded before the LIST names it.
        R.r1 = await fundDoge('TOKEN.TPB1.R1', 5);
        const others = await chainRail.withRail(state.dogeRail, async () => [
            await cryptoHelper.getNewAddress('TOKEN.TPB1.R2', 'dogecoin', NETWORK, null, 'legacy', 0),
            await cryptoHelper.getNewAddress('TOKEN.TPB1.R3', 'dogecoin', NETWORK, null, 'legacy', 0),
        ]);
        const recipients = [R.r1.address].concat(others.map((o) => o.address));
        ev.recipients = recipients;
        await state.venue.refreshVenuePrices();
        const list = await dogeAction(R.holder, 'LIST|0|2||' + recipients.join('|'), 'lists');
        assert.strictEqual(list.status, 'valid', 'the recipient LIST graded ' + list.status);
        const airdrop = await dogeAction(R.holder, 'AIRDROP|0|' + T.bridged + '|' + EACH + '|' + list.actionIndex + '|', 'airdrops');
        ev.airdrop = { list: list.actionIndex, tx: airdrop.tx, status: airdrop.status };
        assert.strictEqual(airdrop.status, 'valid', 'the AIRDROP of ' + EACH + ' ' + T.bridged + ' graded ' + airdrop.status);
        // Every recipient holds exactly its share of the airdrop.
        const landed = {};
        for (const a of recipients) landed[a] = Number(await state.venue.addressBalance('DOGE', a, T.bridged));
        ev.landed = landed;
        for (const a of recipients) assert.strictEqual(landed[a], EACH, a + ' holds ' + landed[a] + ' ' + T.bridged + ' and not ' + EACH);
        R.airdropped = true;
    });
});

bridgeRailSuite(GROUP, function () {
    it('token TPB1: the airdrop recipient burns ' + BURN_A + ' then ' + BURN_B + ' back to one fresh BTC address, each released exactly', async function () {
        this.timeout(0);
        if (needsFederation(this, 'token TPB1 burns')) return;
        const T = state.tokens, R = P(), ev = state.evidence.tpb1;
        assert.ok(state.evidence.at1_dogeChild && T.tick, 'TPB1 burns AT1\'s bridged copy, so AT1 must have run');
        assert.ok(R.airdropped && ev, 'the TPB1 lock and airdrop half must have run');
        R.btcDest = await cryptoHelper.getNewAddress('TOKEN.TPB1.BTCDEST', 'bitcoin', NETWORK, null, 'legacy', 0);
        ev.btcDest = R.btcDest.address;
        ev.settle = await settleTick(T.tick, T.bridged);

        // The starting point: the full airdrop and an empty BTC address.
        const before = await readings('before', T.tick, T.bridged, R.r1, R.btcDest.address);
        ev.before = before;
        assert.strictEqual(before.recipient, EACH, 'the recipient holds ' + before.recipient + ' and not its airdrop of ' + EACH);
        assert.strictEqual(before.btcDest, 0, 'the fresh BTC address already holds ' + before.btcDest);

        ev.burnA = await burnAndSettle('a', R.r1, T.bridged, R.btcDest.address, BURN_A, []);
        const afterA = await readings('after_a', T.tick, T.bridged, R.r1, R.btcDest.address);
        ev.afterA = afterA;
        assertStep('a', before, afterA, BURN_A, BURN_A, EACH - BURN_A);

        ev.burnB = await burnAndSettle('b', R.r1, T.bridged, R.btcDest.address, BURN_B, [ev.burnA.transferId]);
        const afterB = await readings('after_b', T.tick, T.bridged, R.r1, R.btcDest.address);
        ev.afterB = afterB;
        assertStep('b', afterA, afterB, BURN_B, BURN_A + BURN_B, EACH - BURN_A - BURN_B);
        assert.notStrictEqual(ev.burnB.transferId, ev.burnA.transferId, 'burn b matched burn a\'s transfer');
        // The escrow as a fresh getbridgebalances reports it, quoted for the record.
        ev.escrowNow = escrowOf(await state.venue.bridgeBalances('BTC', T.tick), 'DOGE');
    });
});
