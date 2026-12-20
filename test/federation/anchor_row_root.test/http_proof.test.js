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

function bodyOf(value){
    let body = value;
    for(const key of ['result', 'data']){
        if(body && body[key] && !Array.isArray(body)) body = body[key];
    }
    return body;
}

function rowsOf(document){
    const body = bodyOf(document);
    if(Array.isArray(body)) return body;
    if(body && Array.isArray(body.rows)) return body.rows;
    throw new Error('anchor rows response has no rows array');
}

function valueOf(body, snake, camel){
    if(body && body[snake] != null) return body[snake];
    return body && body[camel];
}

function proofInput(document, fallbackRow){
    const body = bodyOf(document);
    const row = body && (body.row || body.leaf) || fallbackRow || {};
    return {
        rowJson: valueOf(row, 'row_json', 'rowJson'),
        kind: row.kind || (body && body.kind),
        leafIndex: Number(valueOf(body, 'leaf_index', 'leafIndex')),
        siblings: body && (body.siblings || body.proof),
        rowCount: Number(valueOf(body, 'row_count', 'rowCount')),
        rowRoot: valueOf(body, 'row_root', 'rowRoot')
    };
}

async function requestJson(url, headers){
    const response = await fetch(url, { headers: headers || {} });
    assert.ok(response.ok, 'request succeeded: ' + url + ' (' + response.status + ')');
    return response.json();
}

function verified(result){
    return result === true || Boolean(result && result.verified === true);
}

function verifyServedProof(verifyAnchorRow, document, fallbackRow){
    const input = proofInput(document, fallbackRow);
    assert.strictEqual(typeof input.rowJson, 'string', 'proof preserves the exact row JSON string');
    assert.ok(Array.isArray(input.siblings), 'proof carries sibling hashes');
    assert.ok(verified(verifyAnchorRow(input)), 'SDK accepts the served row proof');
    const tampered = Object.assign({}, input, { rowJson: input.rowJson + ' ' });
    let accepted = false;
    try { accepted = verified(verifyAnchorRow(tampered)); }
    catch (error) { accepted = false; }
    assert.strictEqual(accepted, false, 'SDK rejects a byte-tampered row');
    return input;
}

module.exports = { bodyOf, rowsOf, proofInput, requestJson, verifyServedProof };

