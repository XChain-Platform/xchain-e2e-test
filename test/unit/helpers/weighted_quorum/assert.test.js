/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 ********************************************************************/

'use strict';

const assert = require('assert');
const { ValidatorIdentity } = require('../../../helpers/multiValidatorHubHelper');
const { assertWeightedQuorumCertificate } = require('../../../helpers/weighted_quorum/assert');

const CANONICAL = 'weighted-certificate-test-payload';

function identities(count) {
    return Array.from({ length: count }, () => {
        const generated = ValidatorIdentity.generate();
        return new ValidatorIdentity(generated.privkeyHex);
    });
}

function validators(ids, weights, sources) {
    return ids.map((identity, i) => ({
        pubkey: identity.getPubkeyHex(),
        source: sources ? sources[i] : 's' + i,
        weight: weights[i]
    }));
}

function signatures(ids, indexes, canonical) {
    return indexes.map((index) => ({
        pubkey: ids[index].getPubkeyHex(),
        sig: ids[index].sign(canonical || CANONICAL)
    }));
}

describe('weighted quorum certificate assertion', function () {
    it('rejects one valid signer holding 4000 of 10000 stake', function () {
        const ids = identities(4);
        const snapshot = validators(ids, ['4000', '3000', '2000', '1000']);
        assert.throws(() => assertWeightedQuorumCertificate(
            signatures(ids, [0]), CANONICAL, snapshot), /below quorum/);
    });

    it('rejects a three-signer count majority holding only 6000 of 10000 stake', function () {
        const ids = identities(4);
        const snapshot = validators(ids, ['4000', '3000', '2000', '1000']);
        assert.throws(() => assertWeightedQuorumCertificate(
            signatures(ids, [1, 2, 3]), CANONICAL, snapshot), /below quorum/);
    });

    it('accepts two distinct sources holding 7000 of 10000 stake', function () {
        const ids = identities(4);
        const snapshot = validators(ids, ['4000', '3000', '2000', '1000']);
        const result = assertWeightedQuorumCertificate(signatures(ids, [0, 1]), CANONICAL, snapshot);
        assert.deepStrictEqual(result, { signedWeight: 7000n, totalWeight: 10000n });
    });

    it('counts two signer keys from one stake source only once', function () {
        const ids = identities(4);
        const snapshot = validators(ids, ['4000', '4000', '3000', '3000'], ['sA', 'sA', 'sB', 'sC']);
        assert.throws(() => assertWeightedQuorumCertificate(
            signatures(ids, [0, 1]), CANONICAL, snapshot), /signed weight 4000\/10000/);
    });

    it('rejects a valid signer outside the seeded snapshot', function () {
        const ids = identities(5);
        const snapshot = validators(ids.slice(0, 4), ['4000', '3000', '2000', '1000']);
        assert.throws(() => assertWeightedQuorumCertificate(
            signatures(ids, [0, 1, 4]), CANONICAL, snapshot), /outside the seeded snapshot/);
    });

    it('rejects a signature over a different canonical payload', function () {
        const ids = identities(4);
        const snapshot = validators(ids, ['4000', '3000', '2000', '1000']);
        const sigs = signatures(ids, [0, 1]);
        sigs[1].sig = ids[1].sign('different-payload');
        assert.throws(() => assertWeightedQuorumCertificate(
            sigs, CANONICAL, snapshot), /must verify/);
    });
});
