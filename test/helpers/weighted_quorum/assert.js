'use strict';

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************/

const assert = require('assert');
const { ValidatorIdentity } = require('../multiValidatorHubHelper');

function snapshotIndex(validators, label) {
    const pubkeyToSource = new Map();
    const weightBySource = new Map();
    for (const validator of validators || []) {
        const source = validator && validator.source == null ? '' : String(validator.source);
        const pubkey = validator && validator.pubkey == null ? '' : String(validator.pubkey).toLowerCase();
        const weight = validator && validator.weight == null ? '' : String(validator.weight).trim();
        assert.ok(source.trim(), label + ': every snapshot row must name a stake source');
        assert.ok(pubkey, label + ': every snapshot row must name a pubkey');
        assert.match(weight, /^\d+$/, label + ': snapshot weights must be non-negative integers');
        pubkeyToSource.set(pubkey, source);
        if (!weightBySource.has(source)) weightBySource.set(source, BigInt(weight));
    }
    const totalWeight = [...weightBySource.values()].reduce((sum, weight) => sum + weight, 0n);
    assert.ok(totalWeight > 0n, label + ': snapshot stake must be positive');
    return { pubkeyToSource, weightBySource, totalWeight };
}

function assertWeightedQuorumCertificate(sigs, canonical, validators, label) {
    label = label || 'weighted certificate';
    assert.ok(Array.isArray(sigs) && sigs.length > 0, label + ': must carry at least one signature');
    const index = snapshotIndex(validators, label);
    const seenPubkeys = new Set();
    const signingSources = new Set();
    for (const signature of sigs) {
        const pubkey = String(signature && signature.pubkey || '').toLowerCase();
        assert.ok(!seenPubkeys.has(pubkey), label + ': duplicate signer pubkey ' + pubkey);
        seenPubkeys.add(pubkey);
        assert.ok(ValidatorIdentity.verify(canonical, signature && signature.sig, pubkey),
            label + ': signature from ' + pubkey + ' must verify');
        assert.ok(index.pubkeyToSource.has(pubkey),
            label + ': signer ' + pubkey + ' is outside the seeded snapshot');
        signingSources.add(index.pubkeyToSource.get(pubkey));
    }
    const signedWeight = [...signingSources]
        .reduce((sum, source) => sum + index.weightBySource.get(source), 0n);
    assert.ok(3n * signedWeight > 2n * index.totalWeight,
        label + ': signed weight ' + signedWeight + '/' + index.totalWeight
        + ' from sources [' + [...signingSources].join(', ') + '] is below quorum');
    return { signedWeight, totalWeight: index.totalWeight };
}

module.exports = { assertWeightedQuorumCertificate };
