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
const path = require('path');
const { parseAnchorV3 } = require('../../helpers/anchor_fold/parse_anchor_v3');
const { S, PLATFORM_ROOT, SERVICE_ENDPOINTS } = require('./state.test');
const venue = require('./venue.test');
const { mirrorRootForReadApis } = require('./mirror.test');
const { rowsOf, proofInput, requestJson, verifyServedProof } = require('./http_proof.test');

function siblingModule(relativePath){
    return require(path.join(PLATFORM_ROOT, relativePath));
}

function sdkModules(){
    return {
        light: siblingModule('xchain-sdk/src/protocol/light_client.js'),
        rowProof: siblingModule('xchain-sdk/src/protocol/light_client/anchor_row_proof.js')
    };
}

function origin(host, port){
    const raw = /^https?:\/\//.test(String(host)) ? String(host) : 'http://' + String(host);
    const url = new URL(raw);
    if(!url.port) url.port = String(port);
    return url.toString().replace(/\/$/, '');
}

function hubHeaders(){
    return SERVICE_ENDPOINTS.hubKey ? { 'x-api-key': SERVICE_ENDPOINTS.hubKey } : {};
}

async function anchoredBatch(rowRoot){
    const rows = await S.hub.db.doQuery(
        'SELECT * FROM anchor_root_batches WHERE network = ? AND row_root = ?',
        ['regtest', rowRoot]
    );
    assert.strictEqual(rows.length, 1, 'hub stores one row-root batch');
    assert.strictEqual(String(rows[0].status), 'anchored', 'hub marks the row-root batch anchored');
    assert.strictEqual(String(rows[0].anchor_txid), S.broadcasts[0].txid,
        'hub batch points at the one DOGE transaction');
    return rows[0];
}

async function assertQuarantineAndStamp(){
    const quarantine = await S.hub.db.doQuery(
        'SELECT kind, row_key, reason FROM anchor_row_quarantine WHERE network = ? AND row_key = ?',
        ['regtest', S.badTransferId]
    );
    assert.strictEqual(quarantine.length, 1, 'bad bridge row is quarantined');
    assert.strictEqual(String(quarantine[0].kind), 'bridge_transfers');
    assert.match(String(quarantine[0].reason), /signature|quorum/i,
        'quarantine records the signature-quorum reason');

    const rows = await S.hub.db.doQuery(
        'SELECT transfer_id, anchor_txid, batch_seq, archived_status FROM bridge_transfers ' +
        'WHERE transfer_id IN (?, ?) ORDER BY transfer_id',
        [S.goodTransferId, S.badTransferId]
    );
    const good = rows.find((row) => String(row.transfer_id) === S.goodTransferId);
    const bad = rows.find((row) => String(row.transfer_id) === S.badTransferId);
    assert.ok(good && good.anchor_txid, 'good bridge row is stamped by the root anchor');
    assert.strictEqual(String(good.anchor_txid), S.broadcasts[0].txid);
    assert.ok(good.batch_seq != null && good.archived_status === 'finalized',
        'good row carries its archive batch identity');
    assert.ok(bad && bad.anchor_txid == null && bad.batch_seq == null,
        'quarantined bridge row stays unstamped');
}

// Each section's verdict from the SDK light client, with this hub as the sole weight-1 signer.
function sdkSectionVerdicts(payload){
    const { light } = sdkModules();
    const validators = [{
        pubkey: S.identity.getPubkeyHex().toLowerCase(),
        source: S.identity.getPubkeyHex().toLowerCase(), weight: '1'
    }];
    return light.parseAnchorV3(payload).sections.map((section) => {
        const checkpoint = light.anchorBundleSection(payload, section.chain);
        const result = light.verifyAnchoredCheckpoint({
            checkpoint, validators, confirmations: 1000, minDepth: 1, network: 'regtest'
        });
        return { chain: section.chain, verified: result.verified, reason: result.reason };
    });
}

function assertSdkSections(payload, rowRoot){
    const parsed = sdkModules().light.parseAnchorV3(payload);
    assert.strictEqual(Number(parsed.archive_count), 2, 'SDK parses row-root archive form 2');
    assert.strictEqual(String(parsed.archive.row_root), rowRoot, 'SDK sees the signed row root');
    for(const verdict of sdkSectionVerdicts(payload)){
        assert.strictEqual(verdict.verified, true,
            verdict.chain + ' section verifies in the SDK light client: ' + verdict.reason);
    }
}

async function sourceProof(base, rowsPath, proofPath, headers){
    const rowsDocument = await requestJson(base + rowsPath, headers);
    const rows = rowsOf(rowsDocument);
    const selected = rows.find((row) => String(row.row_key || row.rowKey) === S.goodTransferId) || rows[0];
    assert.ok(selected, 'row source serves at least one committed row');
    const leafIndex = Number(selected.leaf_index != null ? selected.leaf_index : selected.leafIndex);
    assert.ok(Number.isSafeInteger(leafIndex) && leafIndex >= 0, 'served row carries a leaf index');
    const proofDocument = await requestJson(base + proofPath + leafIndex, headers);
    const { verifyAnchorRow } = sdkModules().rowProof;
    const verifiedInput = verifyServedProof(verifyAnchorRow, proofDocument, selected);
    assert.strictEqual(verifiedInput.leafIndex, leafIndex, 'proof index matches the selected row');
    return proofInput(proofDocument, selected);
}

// The explorer keys a coin by network, as envelopeHelper.coinPrefix does: R on regtest, T on testnet.
function explorerCoin(){
    if(NETWORK === 'regtest') return 'RDOGE';
    if(NETWORK === 'testnet' || NETWORK === 'testnet4') return 'TDOGE';
    return 'DOGE';
}

async function assertHubAndExplorerProofs(rowRoot){
    await mirrorRootForReadApis(rowRoot);
    const hubBase = origin(SERVICE_ENDPOINTS.hubHost, SERVICE_ENDPOINTS.hubPort);
    const explorerBase = origin(SERVICE_ENDPOINTS.explorerHost, SERVICE_ENDPOINTS.explorerPort);
    const encodedRoot = encodeURIComponent(rowRoot);
    const hub = await sourceProof(hubBase,
        '/anchor/rows/regtest/' + encodedRoot,
        '/anchor/rows/regtest/' + encodedRoot + '/proof/', hubHeaders());
    const coin = explorerCoin();
    const explorer = await sourceProof(explorerBase,
        '/' + coin + '/api/anchor_rows/regtest/' + encodedRoot,
        '/' + coin + '/api/proof/anchor-row/regtest/' + encodedRoot + '/', {});
    assert.strictEqual(hub.rowRoot, explorer.rowRoot, 'hub and explorer prove the same root');
}

async function assertIndexerVerdict(txid, expectedSections){
    const rows = await venue.indexedCycle(txid);
    assert.strictEqual(rows.length, expectedSections + 1,
        'indexer stores every checkpoint section and one row-root archive row');
    const statuses = rows.map((row) => String(row.status));
    // A quorum verdict names no signer set, so a failure carries the set the indexer weighed.
    const failed = !statuses.every((status) => status === 'valid');
    const set = failed ? await venue.publishSetAt(S.snapshotBlock) : [];
    const sdk = failed ? sdkSectionVerdicts(S.broadcasts[0].payload) : [];
    if(failed) console.log('row-root wire refused by the indexer: ' + S.broadcasts[0].payload);
    assert.deepStrictEqual(statuses, Array(rows.length).fill('valid'),
        'indexer marks the complete v3 action valid; publish set at ' + S.snapshotBlock + ': ' +
        JSON.stringify(set) + '; SDK section verdicts: ' + JSON.stringify(sdk));
    const archive = rows.find((row) => row.row_root != null);
    assert.ok(archive, 'indexer exposes the form-2 archive row');
    return archive;
}

function assertSingleReward(){
    const bundles = S.rewards.filter((reward) => reward.type === 'anchor_bundle');
    const archives = S.rewards.filter((reward) => reward.type === 'anchor_archive');
    assert.strictEqual(bundles.length, 1, 'exactly one anchor_bundle reward is derived');
    assert.strictEqual(archives.length, 0, 'form 2 derives no anchor_archive reward');
}

async function driveRowRootCycle(){
    await venue.createCheckpointSet();
    await venue.seedCapabilities();
    await venue.seedBridgeRows();
    S.broadcasts = [];
    S.rewards = [];
    await S.hub.stateAnchorPublisher.flush();
    assert.strictEqual(S.broadcasts.length, 1, 'one anchor cycle broadcasts one DOGE transaction');
    const wire = parseAnchorV3(S.broadcasts[0].payload);
    assert.ok(wire, 'broadcast is ANCHOR v3');
    assert.strictEqual(wire.archiveCount, 2, 'wire carries ARCHIVE_COUNT 2');
    assert.ok(wire.archive.rowCount >= 1, 'wire commits at least one archive row');
    assert.ok(wire.archive.matchCount <= wire.archive.rowCount, 'match count is bounded by row count');
    const indexed = await assertIndexerVerdict(S.broadcasts[0].txid, wire.sections.length);
    assert.strictEqual(String(indexed.row_root), wire.archive.rowRoot,
        'indexer persists the signed row root');
    await anchoredBatch(wire.archive.rowRoot);
    await assertQuarantineAndStamp();
    assertSingleReward();
    assertSdkSections(S.broadcasts[0].payload, wire.archive.rowRoot);
    await assertHubAndExplorerProofs(wire.archive.rowRoot);
}

function installHooks(restoreGates){
    before(venue.startVenue);
    before(venue.startHub);
    afterEach(venue.settleVenue);
    after(venue.stopHub);
    after(async function () {
        try { await venue.stopVenue.call(this); }
        finally { restoreGates(); }
    });
}

function register(){
    it('anchors proven rows in one transaction and quarantines one bad bridge row',
        driveRowRootCycle);
}

module.exports = { installHooks, register };

