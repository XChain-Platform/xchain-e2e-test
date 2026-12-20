/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict';

const assert = require('assert');
const {
    bodyOf, rowsOf, proofInput, verifyServedProof
} = require('../../federation/anchor_row_root.test/http_proof.test');

const ROOT = 'ab'.repeat(32);
const ROW_JSON = '{"transfer_id":"' + 'cd'.repeat(32) + '"}';

function proofDocument(){
    return {
        result: {
            row: { kind: 'bridge_transfers', row_json: ROW_JSON },
            leaf_index: 2, siblings: ['11'.repeat(32), '22'.repeat(32)],
            row_count: 3, row_root: ROOT
        }
    };
}

describe('anchor row-root response support', function () {
    it('unwraps hub and explorer response envelopes without reserializing rows', function () {
        const rows = [{ row_json: ROW_JSON, leaf_index: 2 }];
        assert.deepStrictEqual(rowsOf({ data: { rows } }), rows);
        assert.deepStrictEqual(rowsOf({ result: rows }), rows);
        assert.deepStrictEqual(bodyOf({ result: { data: { ok: true } } }), { ok: true });
        assert.strictEqual(proofInput(proofDocument()).rowJson, ROW_JSON);
    });

    it('accepts the exact served bytes and falsifies a one-byte change', function () {
        const seen = [];
        const verify = (input) => {
            seen.push(input.rowJson);
            return input.rowJson === ROW_JSON && input.rowRoot === ROOT;
        };
        const input = verifyServedProof(verify, proofDocument());
        assert.strictEqual(input.rowJson, ROW_JSON);
        assert.deepStrictEqual(seen, [ROW_JSON, ROW_JSON + ' ']);
    });

    it('fails closed when a source omits proof siblings', function () {
        const document = proofDocument();
        delete document.result.siblings;
        assert.throws(() => verifyServedProof(() => true, document), /sibling hashes/);
    });
});

