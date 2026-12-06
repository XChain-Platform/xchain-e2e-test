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
 * PB1: an AIRDROP recipient returns bridged XCHAIN to BTC in two separate partial v1
 * burns (3, then 1).
 *
 * It runs last, after AT2's second run. It reuses AT7's first recipient (wallet label
 * AT7.R1, 10 XCHAIN on DOGE by airdrop, never a lock destination), funds it with native
 * DOGE for the two fees, and asserts every reading as an exact delta from readings taken
 * just before the first burn.
 *
 * Invariant note: on this rail the hub's DOGE delta equals the escrow's measured
 * non-bridge credits (stray SENDs, AT6 adds one per drive), so a literal delta "0" is
 * unsatisfiable. The case asserts in_flight "0", the delta held to that measured term
 * (assertHubInvariantBacked), and the delta UNCHANGED across each burn; the raw entry
 * is recorded so the literal reading is visible.
 *
 ********************************************************************/

'use strict';

const {
    assert,
    chainRail,
    cryptoHelper,
    transactionHelper,
    burnWireV1,
    classifyInvariant,
    GAS_TICK,
    AT7_EACH,
    state,
    chainHalves,
    assertBacked,
    assertHubInvariantBacked,
    needsFederation,
    bridgeRailSuite,
} = require('./support');

const RECIPIENT_LABEL = 'AT7.R1';
const BURN_A = 3;
const BURN_B = 1;
const FINALIZE_MS = 30 * 60 * 1000;

// Resolve AT7's first recipient record from the harness wallet store (same process).
async function airdropRecipient() {
    const landed = state.evidence.at7 && state.evidence.at7.landed;
    assert.ok(landed, 'PB1 burns from an AT7 airdrop recipient, so AT7 must have run and recorded its landings');
    const wallet = global.wallets && global.wallets[RECIPIENT_LABEL];
    assert.ok(wallet && wallet.addresses && wallet.addresses.length,
        'the harness wallet store holds no ' + RECIPIENT_LABEL + ' record, so the recipient key is unreachable');
    const expected = wallet.addresses[0].address;
    // The recipient must be one AT7 actually airdropped to, or the burns prove nothing about an airdrop.
    assert.ok(Object.prototype.hasOwnProperty.call(landed, expected),
        expected + ' is not one of the AT7 airdrop recipients ' + JSON.stringify(Object.keys(landed)));
    // Fund through the same label and index (same mnemonic, same address) for the two fees.
    const rec = await state.venue.funded('PB1.R1.FEES', () => chainRail.withRail(state.dogeRail,
        () => cryptoHelper.getNewFundedAddress(RECIPIENT_LABEL, 'dogecoin', NETWORK, null, 'legacy', 0, 5, false)));
    // Refunding must land on the airdrop recipient itself, not on a fresh address under the same label.
    assert.strictEqual(rec.address, expected,
        'refunding ' + RECIPIENT_LABEL + ' derived ' + rec.address + ' and not the airdrop recipient ' + expected);
    assert.ok(rec.privateKey, 'the recipient record carries no private key');
    return rec;
}

// Hold until every finalized leg (AT2b's out leg included) has applied, at DOGE depth 1.
async function settleRail() {
    const depth = Number(state.venue.confirmations && state.venue.confirmations.DOGE);
    state.evidence.pb1_depthAtStart = depth;
    if (depth !== 1) await state.venue.rewireHubs({ DOGE: 1 });
    const settled = await state.venue.waitForRailSettled(GAS_TICK, { timeoutMs: 75 * 60 * 1000 });
    assert.ok(settled, 'the rail never settled before PB1 took its readings. Outstanding: ' +
        JSON.stringify(state.venue['_lastSettlePoll']) + '\n' + state.venue.indexerTails(40));
    return settled;
}

// Read every quantity PB1 asserts on, from the venue ledgers and hub 0.
async function readings(recipientAddr, destAddr) {
    const inv = await state.venue.bridgeInvariant(GAS_TICK);
    const doge = inv[GAS_TICK].DOGE;
    const halves = await chainHalves();
    return {
        at: new Date().toISOString(),
        btcDest: await state.venue.addressBalance('BTC', destAddr, GAS_TICK),
        recipientDoge: await state.venue.addressBalance('DOGE', recipientAddr, GAS_TICK),
        escrow: halves.escrow,
        dogeSupply: halves.supply,
        nonBridge: halves.nonBridge.net,
        backed: halves.backed,
        invariant: doge,
        halves: halves,
    };
}

// Broadcast one v1 burn and wait for its finalized row and its BTC settlement.
async function burnAndSettle(tag, recipient, destAddr, amount, excludeIds) {
    // Reseed before the burn (the per-case reseed is up to 45 min old by burn b).
    await state.venue.refreshVenuePrices();
    const tBroadcast = Date.now();
    const tx = await chainRail.withRail(state.dogeRail, () =>
        transactionHelper.createAndSendTransaction(recipient, burnWireV1(destAddr, amount, '')));
    console.log('  PB1 ' + tag + ': burn of ' + amount + ' broadcast in ' + tx);
    // Match by destination and amount, never an earlier burn's transfer id.
    const row = await state.venue.waitForFinalizedTransfer(
        (r) => String(r.src_chain) === 'DOGE' && String(r.dest_chain) === 'BTC' &&
               String(r.dest_address) === destAddr && Number(r.amount) === amount &&
               !excludeIds.includes(String(r.transfer_id)),
        { timeoutMs: FINALIZE_MS });
    const tFinalized = Date.now();
    assert.ok(row, 'PB1 ' + tag + ': no finalized DOGE->BTC transfer of ' + amount + ' to ' + destAddr +
        ' (tx ' + tx + ').\n' + state.venue.hubTails(30));
    const applied = await state.venue.waitForBridgeApplied('BTC', row.transfer_id);
    const tApplied = Date.now();
    assert.ok(applied, 'PB1 ' + tag + ': the venue BTC indexer never applied ' + row.transfer_id +
        '.\n' + state.venue.indexerTails(40));
    // Assert the source leg finalized exactly once, as AT2 does.
    const dupes = (await state.venue.duplicateSourceTransfers()).filter((g) =>
        String(g.srcChain) === String(row.src_chain) && String(g.actionIndex) === String(row.src_action_index));
    assert.deepStrictEqual(dupes, [], 'PB1 ' + tag + ': the burn at ' + row.src_chain + ':' +
        row.src_action_index + ' finalized as more than one transfer: ' + JSON.stringify(dupes));
    const leg = { tx: tx, transferId: String(row.transfer_id), srcActionIndex: String(row.src_action_index),
        finalizedOn: row.finalizedOn, effectiveTime: String(row.effective_time),
        appliedBlock: String(applied.block_index),
        broadcastToFinalizedS: Math.round((tFinalized - tBroadcast) / 1000),
        broadcastToAppliedS: Math.round((tApplied - tBroadcast) / 1000) };
    console.log('  PB1 ' + tag + ': ' + JSON.stringify(leg));
    return leg;
}

// Assert one burn's exact deltas and the hub invariant after it.
function assertStep(tag, prev, now, amount, expectDest, expectRecipient) {
    // The BTC address holds the running total and gained exactly this burn.
    assert.strictEqual(Number(now.btcDest), expectDest,
        'PB1 ' + tag + ': the BTC address holds ' + now.btcDest + ' and not ' + expectDest);
    assert.strictEqual(Number(now.btcDest) - Number(prev.btcDest), amount,
        'PB1 ' + tag + ': the BTC address gained ' + (Number(now.btcDest) - Number(prev.btcDest)) + ', not ' + amount);
    // The DOGE supply and the BTC escrow each fell by exactly the burn.
    assert.strictEqual(Number(prev.dogeSupply) - Number(now.dogeSupply), amount,
        'PB1 ' + tag + ': the DOGE XCHAIN supply moved ' + prev.dogeSupply + ' -> ' + now.dogeSupply);
    assert.strictEqual(Number(prev.escrow) - Number(now.escrow), amount,
        'PB1 ' + tag + ': ADDRESS.BRIDGE_DOGE on BTC moved ' + prev.escrow + ' -> ' + now.escrow);
    // The recipient keeps exactly what it has not burned yet.
    assert.strictEqual(Number(now.recipientDoge), expectRecipient,
        'PB1 ' + tag + ': the recipient holds ' + now.recipientDoge + ' XCHAIN on DOGE, not ' + expectRecipient);
    // No stray credit reached the escrow during the burn.
    assert.strictEqual(Number(now.nonBridge), Number(prev.nonBridge),
        'PB1 ' + tag + ': the escrow non-bridge term moved ' + prev.nonBridge + ' -> ' + now.nonBridge);
    assertBacked(now.halves, 'PB1 ' + tag);
    // Nothing is in flight, the hub delta matches the measured term, and the delta did not move.
    assert.strictEqual(String(now.invariant.in_flight), '0',
        'PB1 ' + tag + ': in_flight reads ' + now.invariant.in_flight + ': ' + JSON.stringify(now.invariant));
    assertHubInvariantBacked(now.invariant, now.halves, 'PB1 ' + tag);
    assert.strictEqual(classifyInvariant(now.invariant).delta, classifyInvariant(prev.invariant).delta,
        'PB1 ' + tag + ': the hub delta moved ' + prev.invariant.delta + ' -> ' + now.invariant.delta);
}

// Strip the halves objects (already summarized) before recording a reading.
function brief(r) {
    return { at: r.at, btcDest: r.btcDest, recipientDoge: r.recipientDoge, escrow: r.escrow,
        dogeSupply: r.dogeSupply, nonBridge: r.nonBridge, backed: r.backed, invariant: r.invariant };
}

// ── PB1 ────────────────────────────────────────────────────────────────────────
bridgeRailSuite('PB1: an airdrop recipient burns back to BTC in two partial burns', function () {

    it('burns ' + BURN_A + ' then ' + BURN_B + ' from an AT7 airdrop recipient to one BTC address, each released exactly', async function () {
        this.timeout(0);
        if (needsFederation(this, 'PB1')) return;
        assert.ok(state.baseline, 'PB1 runs on the drained baseline, so the baseline case must have run');

        const recipient = await airdropRecipient();
        const dest = await cryptoHelper.getNewAddress('PB1.DEST', 'bitcoin', NETWORK, null, 'legacy', 0);
        const settled = await settleRail();
        const ev = { recipient: recipient.address, dest: dest.address,
            settledApplied: settled.applied.length, depthAtStart: state.evidence.pb1_depthAtStart };
        state.evidence.pb1 = ev;

        const before = await readings(recipient.address, dest.address);
        ev.before = brief(before);
        console.log('  PB1 before: ' + JSON.stringify(ev.before));
        // The starting point: the full airdrop, an empty BTC address, nothing in flight.
        assert.strictEqual(Number(before.recipientDoge), AT7_EACH,
            'the recipient ' + recipient.address + ' holds ' + before.recipientDoge + ' and not its airdrop of ' + AT7_EACH);
        assert.strictEqual(Number(before.btcDest), 0, 'the fresh BTC address already holds ' + before.btcDest);
        assert.strictEqual(String(before.invariant.in_flight), '0',
            'something is in flight before PB1 starts: ' + JSON.stringify(before.invariant));

        ev.burnA = await burnAndSettle('a', recipient, dest.address, BURN_A, []);
        const afterA = await readings(recipient.address, dest.address);
        ev.afterA = brief(afterA);
        console.log('  PB1 after a: ' + JSON.stringify(ev.afterA));
        assertStep('a', before, afterA, BURN_A, BURN_A, AT7_EACH - BURN_A);

        ev.burnB = await burnAndSettle('b', recipient, dest.address, BURN_B, [ev.burnA.transferId]);
        const afterB = await readings(recipient.address, dest.address);
        ev.afterB = brief(afterB);
        console.log('  PB1 after b: ' + JSON.stringify(ev.afterB));
        assertStep('b', afterA, afterB, BURN_B, BURN_A + BURN_B, AT7_EACH - BURN_A - BURN_B);
        assert.notStrictEqual(ev.burnB.transferId, ev.burnA.transferId, 'burn b matched burn a\'s transfer');
    });
});
