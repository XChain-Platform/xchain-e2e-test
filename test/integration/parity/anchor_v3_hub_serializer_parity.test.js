/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 ********************************************************************/

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path   = require('path');

const { parseAnchorV3 } = require('../../helpers/anchor_fold/parse_anchor_v3');

let StateAnchorPublisher;
let golden;

function sha256(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function resolveHubRoot() {
    const hubRoot = path.join(path.resolve(__dirname, '../../../..'), 'xchain-hub');
    try {
        require.resolve(path.join(hubRoot, 'package.json'));
        return hubRoot;
    } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND') return null;
        throw error;
    }
}

function resolveFixtureReference(bundle, field) {
    if (Array.isArray(bundle[field])) return bundle[field];
    assert.strictEqual(bundle[field], `same as bundle_v3.${field}`,
        `${field} fixture reference`);
    return golden.fixture.bundle_v3[field];
}

function vectorSections(bundle, decoyWrapper) {
    return resolveFixtureReference(bundle, 'sections').map(row => ({
        ...row,
        validator_signatures: JSON.stringify(decoyWrapper && row.chain === 'BTC'
            ? [{ pubkey: 'decoy-pubkey', sig: 'decoy-signature' }]
            : row.validator_signatures)
    }));
}

function vectorArchive(bundle) {
    const wrapper = resolveFixtureReference(bundle, 'sections').find(row => row.chain === 'BTC');
    return {
        wrapperSectionIndex: bundle.wrapper_section_index,
        batchSeq: bundle.match_batch_seq,
        count: bundle.match_count,
        crc: bundle.batch_crc32,
        chunks: [bundle.archive_b64],
        signatures: wrapper.validator_signatures
    };
}

function buildFixturePayload(bundle) {
    const publisher = Object.create(StateAnchorPublisher.prototype);
    const header = { network: bundle.network, snapshot_block: bundle.snapshot_block };
    const archive = bundle.archive_count === 0 ? null : vectorArchive(bundle);
    return publisher.buildV3Payload(header, vectorSections(bundle, archive !== null), archive,
        bundle.publisher, resolveFixtureReference(bundle, 'attest_sigs'));
}

function expectedArchive(bundle) {
    return {
        wrapperSectionIndex: bundle.wrapper_section_index,
        matchBatchSeq: bundle.match_batch_seq,
        matchCount: bundle.match_count,
        batchCrc32: bundle.batch_crc32,
        totalChunks: bundle.total_chunks,
        archiveB64: bundle.archive_b64
    };
}

describe('ANCHOR v3 hub serializer parity', function () {
    before(function () {
        const hubRoot = resolveHubRoot();
        if (!hubRoot) {
            const reason = 'xchain-hub sibling is absent';
            console.log('ANCHOR v3 hub serializer parity: ' + reason + '; skipping');
            if (process.env.XCHAIN_REQUIRE_SIBLINGS === '1') throw new Error(reason);
            this.skip();
            return;
        }
        StateAnchorPublisher = require(path.join(hubRoot, 'src/anchor/publisher'));
        golden = require(path.join(hubRoot, 'test/fixtures/anchor_canonical_vectors.json'));
    });

    it('serializes the archive-bearing fixture byte for byte and by sha256', function () {
        const actual = buildFixturePayload(golden.fixture.bundle_v3);
        assert.strictEqual(actual, golden.vectors.v3, 'archive-bearing v3 bytes');
        assert.strictEqual(sha256(actual), sha256(golden.vectors.v3),
            'archive-bearing v3 sha256');
    });

    it('serializes the archive-free fixture byte for byte and by sha256', function () {
        const actual = buildFixturePayload(golden.fixture.bundle_v3_no_archive);
        assert.strictEqual(actual, golden.vectors.v3_no_archive, 'archive-free v3 bytes');
        assert.strictEqual(sha256(actual), sha256(golden.vectors.v3_no_archive),
            'archive-free v3 sha256');
    });

    it('parses the frozen v3 vector back to its folded fixture fields', function () {
        const bundle = golden.fixture.bundle_v3;
        const parsed = parseAnchorV3(golden.vectors.v3);
        assert.strictEqual(parsed.sections.length, bundle.sections.length, 'section count');
        assert.strictEqual(parsed.archiveCount, bundle.archive_count, 'archive count');
        assert.deepStrictEqual(parsed.archive, expectedArchive(bundle), 'archive fields');
        assert.strictEqual(parsed.publisher, bundle.publisher, 'publisher');
    });
});
