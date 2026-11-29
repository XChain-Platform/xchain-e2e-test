'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert');
const { checkpointRoundObservation } = require('../../../helpers/weighted_quorum/pending_round');

const EXPECTED = { chain: 'BTC', network: 'regtest', blockIndex: 500, snapshotBlock: 100 };
const PUBKEYS = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];

function pending(pubkeys, overrides) {
    return {
        cp: Object.assign({
            chain: 'BTC', network: 'regtest', block_index: 500, snapshot_block: 100
        }, overrides),
        signatures: new Map(pubkeys.map((pubkey) => [pubkey, 'sig']))
    };
}

function mesh(roundsByHub) {
    return {
        hubs: roundsByHub.map((rounds) => ({
            stateCheckpoints: { pending: new Map(rounds.map((round, i) => [String(i), round])) }
        }))
    };
}

describe('weighted checkpoint pending-round observation', function () {
    it('reports a dead round as not observed', function () {
        const observed = checkpointRoundObservation(mesh([[], [], []]), EXPECTED, PUBKEYS);
        assert.deepStrictEqual(observed, { ok: false, rounds: 0, keys: [] });
    });

    it('rejects a matching round that has not collected every live signature', function () {
        const observed = checkpointRoundObservation(mesh([[pending(PUBKEYS.slice(0, 2))]]), EXPECTED, PUBKEYS);
        assert.strictEqual(observed.ok, false);
        assert.deepStrictEqual(observed.keys, PUBKEYS.slice(0, 2));
    });

    it('accepts exactly one matching round with every expected signature', function () {
        const observed = checkpointRoundObservation(mesh([[pending(PUBKEYS)], [], []]), EXPECTED, PUBKEYS);
        assert.deepStrictEqual(observed, { ok: true, rounds: 1, keys: PUBKEYS });
    });

    it('rejects multiple matching leader rounds', function () {
        const observed = checkpointRoundObservation(mesh([[pending(PUBKEYS)], [pending(PUBKEYS)]]), EXPECTED, PUBKEYS);
        assert.deepStrictEqual(observed, { ok: false, rounds: 2, keys: [] });
    });

    it('ignores pending rounds for another checkpoint', function () {
        const other = pending(PUBKEYS, { block_index: 499 });
        const observed = checkpointRoundObservation(mesh([[other]]), EXPECTED, PUBKEYS);
        assert.deepStrictEqual(observed, { ok: false, rounds: 0, keys: [] });
    });
});
