// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict';

function matchesCheckpoint(cp, expected) {
    return cp.chain === expected.chain && cp.network === expected.network
        && cp.block_index === expected.blockIndex
        && cp.snapshot_block === expected.snapshotBlock;
}

function matchingCheckpointRounds(mvh, expected) {
    const rounds = [];
    mvh.hubs.forEach((hub, hubIndex) => {
        for (const pending of hub.stateCheckpoints.pending.values()) {
            if (matchesCheckpoint(pending.cp, expected)) rounds.push({ hubIndex, pending });
        }
    });
    return rounds;
}

function checkpointRoundObservation(mvh, expected, expectedPubkeys) {
    const rounds = matchingCheckpointRounds(mvh, expected);
    const keys = rounds.length === 1 ? [...rounds[0].pending.signatures.keys()].sort() : [];
    return {
        ok: rounds.length === 1 && keys.length === expectedPubkeys.length
            && keys.every((key, i) => key === expectedPubkeys[i]),
        rounds: rounds.length,
        keys
    };
}

module.exports = { matchingCheckpointRounds, checkpointRoundObservation };
