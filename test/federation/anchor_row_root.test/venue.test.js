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
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { encode: wifEncode } = require('wif');

const venueHooks = require('../../initial_check.test.js').mochaHooks;
const cryptoHelper = require('../../helpers/core/cryptoHelper');
const CryptoNetworks = require('../../../src/crypto_networks');
const {
    MultiValidatorHub, ValidatorIdentity, loadHubModule
} = require('../../helpers/multiValidatorHubHelper');
const { stageSignerFiles } = require('../../helpers/core/staged_signer');
const { startDisposableHubDb } = require('../../helpers/disposableHubDb');
const { seedWeightSnapshot } = require('../../helpers/seededWeightSnapshot');
const { S, HUB_DB_NAME, indexerQuery, sleep } = require('./state.test');

const MANAGED_ENV = [
    'XDEX_SEED_LOCAL_VALIDATOR', 'XDEX_SNAPSHOT_BLOCK', 'CHECKPOINT_CHAINS',
    'CHECKPOINT_CONFIRMATIONS', 'CHECKPOINT_POLL_MS', 'ANCHOR_INTERVAL_MS',
    'XCHAIN_CONFIRMATIONS_DOGE', 'DOGE_INDEXER_URL', 'DOGE_NETWORK',
    'DOGE_ADDRESS', 'DOGE_WIF', 'DOGE_ENCODER_URL', 'HUB_SIGNER_MODULE'
];
const priorEnv = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));

function restoreManagedEnv(){
    for(const key of MANAGED_ENV){
        if(priorEnv[key] === undefined) delete process.env[key];
        else process.env[key] = priorEnv[key];
    }
}

async function indexedBtcBlock(){
    const url = process.env.BTC_INDEXER_API_URL;
    assert.ok(url, 'the BTC indexer URL is configured');
    const headers = { 'content-type': 'application/json' };
    if(process.env.BTC_INDEXER_API_KEY) headers['x-api-key'] = process.env.BTC_INDEXER_API_KEY;
    const response = await fetch(url, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getlatestblock', params: {} })
    });
    assert.ok(response.ok, 'the BTC indexer latest-block request succeeded');
    const body = await response.json();
    const block = Number(body.result && body.result.block_index);
    assert.ok(Number.isSafeInteger(block) && block >= 0, 'the BTC indexer returned a committed block');
    return block;
}

async function unusedSnapshotBlock(){
    const latest = await indexedBtcBlock();
    const floor = Math.max(0, latest - 1024);
    const ceiling = Math.max(0, latest - 12);
    const rows = await indexerQuery(
        'SELECT DISTINCT snapshot_block FROM capability_snapshots ' +
        'WHERE snapshot_block BETWEEN ? AND ?', [floor, ceiling]
    );
    const occupied = new Set(rows.map((row) => Number(row.snapshot_block)));
    for(let candidate = ceiling; candidate >= floor; candidate--){
        if(!occupied.has(candidate)) return candidate;
    }
    assert.fail('no unused BTC snapshot block is available for the row-root fixture');
}

function stageProductionSigner(addressInfo){
    S.signerDir = path.join(os.tmpdir(), 'xchain-anchor-row-root-signer-' + process.pid);
    stageSignerFiles(S.signerDir);
    const network = CryptoNetworks.getBitcoinJsNetwork(COIN + '-' + NETWORK);
    process.env.DOGE_NETWORK = COIN + '-' + NETWORK;
    process.env.DOGE_ADDRESS = addressInfo.address;
    process.env.DOGE_WIF = wifEncode({
        version: network.wif, privateKey: Buffer.from(addressInfo.privateKey), compressed: true
    });
    process.env.DOGE_ENCODER_URL = 'http://' + (process.env.ENCODER_URL || 'localhost') + ':' +
        (process.env.ENCODER_API_PORT || '3023');
    process.env.HUB_SIGNER_MODULE = path.join(S.signerDir, 'signer.js');
    return loadHubModule('src/lib/signer_loader.js').loadSignerHooks(process.env);
}

function rewardTracker(){
    return {
        recordAnchorReward: async (type, round, pubkey, blockIndex, network) => {
            const current = S.rewards.find((row) => row.type === type && row.round === Number(round));
            if(!current) S.rewards.push({
                type, round: Number(round), pubkey: String(pubkey).toLowerCase(), blockIndex, network
            });
        }
    };
}

async function wireBroadcastHook(){
    const address = await cryptoHelper.getNewFundedAddress(
        'anchor-row-root-publisher', COIN, NETWORK, null, 'legacy', 0, 12.0, false
    );
    await regtestMinerConnector.generateBlocks(2);
    await utxoTrackerConnector.quiesce({
        timeoutMs: 60000, pollMs: 250, regtestMiner: regtestMinerConnector
    });
    S.signerHooks = stageProductionSigner(address);
    assert.ok(S.signerHooks && S.signerHooks.broadcastFn,
        'production signer exposes a broadcast hook');
    S.hub.stateAnchorPublisher.setBroadcastHook(async (payload) => {
        const result = await S.signerHooks.broadcastFn(payload);
        S.broadcasts.push({ payload, txid: result.txid, phase1_txid: result.phase1_txid });
        await regtestMinerConnector.generateBlocks(1);
        await utxoTrackerConnector.quiesce({
            timeoutMs: 60000, pollMs: 250, regtestMiner: regtestMinerConnector
        });
        return result;
    });
}

async function seedArchiveFloor(){
    const prior = await indexerQuery(
        'SELECT MAX(match_batch_seq) AS max_batch FROM anchor_actions ' +
        'WHERE match_batch_seq IS NOT NULL AND version <> 2'
    );
    if(prior[0].max_batch == null) return;
    await S.hub.db.doQuery(
        `INSERT INTO cross_chain_matches
            (match_id, snapshot_block, network, a_chain, a_action_index, a_tick, a_amount,
             a_payout_addr, b_chain, b_action_index, b_tick, b_amount, b_payout_addr,
             effective_time, validator_signatures, status, batch_seq, archived_status)
         VALUES ('row-root-seq-baseline', ?, 'regtest', 'DOGE', 0, 'X', '0', 'x',
                 'BTC', 0, 'X', '0', 'x', 0, '[]', 'finalized', ?, 'finalized')`,
        [S.snapshotBlock, Number(prior[0].max_batch)]
    );
}

async function startVenue(){
    await venueHooks.beforeAll.call(this);
    assert.strictEqual(COIN + '-' + NETWORK, 'dogecoin-regtest');
}

async function startHub(){
    S.snapshotBlock = await unusedSnapshotBlock();
    process.env.XDEX_SEED_LOCAL_VALIDATOR = '1';
    process.env.XDEX_SNAPSHOT_BLOCK = String(S.snapshotBlock);
    process.env.CHECKPOINT_CHAINS = 'DOGE';
    process.env.CHECKPOINT_CONFIRMATIONS = '2';
    process.env.CHECKPOINT_POLL_MS = '600000';
    process.env.ANCHOR_INTERVAL_MS = '600000000';
    process.env.XCHAIN_CONFIRMATIONS_DOGE = '1';
    if(!process.env.DOGE_INDEXER_URL)
        process.env.DOGE_INDEXER_URL = 'http://localhost:' + (process.env.INDEXER_API_PORT || '3124');
    S.hubDb = await startDisposableHubDb({ forceDocker: true, name: HUB_DB_NAME });
    assert.ok(S.hubDb, 'Docker is required for the disposable hub DB');
    S.mvh = new MultiValidatorHub({
        count: 1, basePort: 34800, startCrossChain: true, startAttestation: false,
        dbNamePrefix: 'XChain_DOGE_Regtest_Anchor_Row_Root_' + process.pid + '_'
    });
    await S.mvh.start();
    S.hub = S.mvh.hubs[0];
    S.identity = new ValidatorIdentity(S.mvh.identities[0].privkeyHex);
    S.hub.peerManager.setEffectiveSignerSet = () => {};
    S.hub.peerManager.effectiveSignerSet = new Set([S.identity.getPubkeyHex().toLowerCase()]);
    S.checkpointEngine = loadHubModule('src/anchor/checkpoint_engine.js');
    S.weightSeed = seedWeightSnapshot(S.mvh, {
        blockIndex: S.snapshotBlock, network: 'regtest'
    });
    S.hub.stateAnchorPublisher.network = 'regtest';
    S.hub.rewardTracker = rewardTracker();
    await wireBroadcastHook();
    await seedArchiveFloor();
}

async function stopHub(){
    if(S.identity && S.snapshotBlock !== null){
        await indexerQuery(
            'DELETE FROM capability_snapshots WHERE snapshot_block = ? AND signing_pubkey = ?',
            [S.snapshotBlock, S.identity.getPubkeyHex().toLowerCase()]
        );
    }
    if(S.weightSeed) S.weightSeed.restore();
    if(S.mvh){
        await S.mvh.stop();
        await S.mvh.dropDatabases();
    }
    if(S.hubDb) await S.hubDb.stop();
}

async function stopVenue(){
    try { await venueHooks.afterAll.call(this); }
    finally { restoreManagedEnv(); }
}

async function settleVenue(){
    await venueHooks.afterEach.call(this);
}

function signedCheckpoint(chain, sequence, snapshotBlock){
    const row = {
        chain, network: 'regtest', block_index: 100000 + sequence,
        block_hash: crypto.randomBytes(32).toString('hex'),
        ledger_hash: crypto.randomBytes(32).toString('hex'),
        actions_hash: crypto.randomBytes(32).toString('hex'),
        contract_hash: crypto.randomBytes(32).toString('hex'),
        checkpoint_seq: sequence, snapshot_block: snapshotBlock,
        state_root: crypto.randomBytes(32).toString('hex'), state_root_version: 1,
        block_merkle_root: crypto.randomBytes(32).toString('hex'), block_merkle_version: 1
    };
    row.validator_signatures = JSON.stringify([{
        pubkey: S.identity.getPubkeyHex().toLowerCase(),
        sig: S.identity.sign(S.checkpointEngine.canonicalCheckpoint(row))
    }]);
    return row;
}

async function insertCheckpoint(row){
    await S.hub.db.doQuery(
        'INSERT INTO state_checkpoints (chain, network, block_index, block_hash, ledger_hash, ' +
        'actions_hash, contract_hash, checkpoint_seq, snapshot_block, validator_signatures, ' +
        'state_root, state_root_version, block_merkle_root, block_merkle_version) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [row.chain, row.network, row.block_index, row.block_hash, row.ledger_hash,
            row.actions_hash, row.contract_hash, row.checkpoint_seq, row.snapshot_block,
            row.validator_signatures, row.state_root, row.state_root_version,
            row.block_merkle_root, row.block_merkle_version]
    );
}

async function createCheckpointSet(){
    await S.hub.stateCheckpoints.tick();
    const rows = await S.hub.db.doQuery(
        "SELECT * FROM state_checkpoints WHERE chain = 'DOGE' AND network = 'regtest' " +
        'AND checkpoint_seq = ? AND snapshot_block = ? AND anchor_txid IS NULL',
        [S.snapshotBlock, S.snapshotBlock]
    );
    assert.strictEqual(rows.length, 1, 'hub produced a DOGE checkpoint');
    const doge = rows[0];
    const sequences = await Promise.all(['BTC', 'DOGE'].map(async (chain) => {
        const result = await indexerQuery(
            'SELECT COALESCE(MAX(checkpoint_seq), -1) + 1 AS sequence FROM anchor_actions ' +
            'WHERE chain = ? AND network = ?', [chain, 'regtest']
        );
        return Number(result[0].sequence);
    }));
    // The hub's own DOGE checkpoint takes seq = snapshot block, and a fresh rail anchors seqs that
    // track recent blocks, so the indexer's next seq can land on it (uq_chain_seq). Stay above both.
    const dogeSequence = Math.max(sequences[1], Number(doge.checkpoint_seq) + 1);
    console.log('row-root checkpoint seqs: hub DOGE ' + doge.checkpoint_seq + ', indexer next DOGE ' +
        sequences[1] + ', fixture DOGE ' + dogeSequence + ', fixture BTC ' + sequences[0]);
    await insertCheckpoint(signedCheckpoint('BTC', sequences[0], Number(doge.snapshot_block)));
    await insertCheckpoint(signedCheckpoint('DOGE', dogeSequence, Number(doge.snapshot_block)));
}

async function seedCapabilities(){
    const pubkey = S.identity.getPubkeyHex().toLowerCase();
    for(const capability of ['oracle_publish', 'archive_publish', 'cross_chain']){
        await indexerQuery(
            'INSERT INTO capability_snapshots (snapshot_block, capability, signing_pubkey, amount, source) ' +
            'VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE amount = VALUES(amount), source = VALUES(source)',
            [S.snapshotBlock, capability, pubkey, '1', pubkey]
        );
        await S.hub.db.doQuery(
            'INSERT IGNORE INTO capability_snapshots ' +
            '(snapshot_block, capability, signing_pubkey, amount, source) VALUES (?, ?, ?, ?, ?)',
            [S.snapshotBlock, capability, pubkey, '1', pubkey]
        );
    }
}

function bridgeRow(transferId){
    return {
        transfer_id: transferId, snapshot_block: S.snapshotBlock, network: 'regtest',
        src_chain: 'BTC', src_action_index: Number.parseInt(transferId.slice(0, 8), 16),
        src_address: 'row_root_source', dest_chain: 'DOGE',
        dest_address: 'row_root_destination', tick: 'XCHAIN', decimals: 8,
        amount: '1.00000000', effective_time: Math.floor(Date.now() / 1000),
        admit_block_btc: null, admit_block_ltc: null, admit_block_doge: null,
        finalizing_view: 0, validator_signatures: '[]', status: 'finalized'
    };
}

async function insertBridge(row){
    await S.hub.db.doQuery(
        `INSERT INTO bridge_transfers
            (transfer_id, snapshot_block, network, src_chain, src_action_index, src_address,
             dest_chain, dest_address, tick, decimals, amount, effective_time, admit_block_btc,
             admit_block_ltc, admit_block_doge, finalizing_view, validator_signatures, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.transfer_id, row.snapshot_block, row.network, row.src_chain, row.src_action_index,
            row.src_address, row.dest_chain, row.dest_address, row.tick, row.decimals,
            row.amount, row.effective_time, row.admit_block_btc, row.admit_block_ltc,
            row.admit_block_doge, row.finalizing_view, row.validator_signatures, row.status]
    );
}

async function seedBridgeRows(){
    S.goodTransferId = crypto.randomBytes(32).toString('hex');
    S.badTransferId = crypto.randomBytes(32).toString('hex');
    const good = bridgeRow(S.goodTransferId);
    good.validator_signatures = JSON.stringify([{
        pubkey: S.identity.getPubkeyHex().toLowerCase(),
        sig: S.identity.sign(S.hub.stateAnchorPublisher.bridgeTransferCanonical(good))
    }]);
    const bad = bridgeRow(S.badTransferId);
    bad.validator_signatures = JSON.stringify([{
        pubkey: S.identity.getPubkeyHex().toLowerCase(), sig: '00'.repeat(64)
    }]);
    await insertBridge(good);
    await insertBridge(bad);
}

async function indexedCycle(txid){
    await regtestMinerConnector.generateBlocks(3);
    for(let attempt = 0; attempt < 60; attempt++){
        const rows = await indexerQuery(
            `SELECT a.*, s.status FROM index_transactions it
             JOIN transactions t ON t.tx_hash_id = it.id
             JOIN actions ac ON ac.tx_index = t.tx_index
             JOIN anchor_actions a ON a.action_index = ac.action_index
             LEFT JOIN index_statuses s ON s.id = a.status_id
             WHERE it.hash = ? ORDER BY a.action_index, a.section_index`, [txid]
        );
        if(rows.length) return rows;
        await sleep(2000);
    }
    return [];
}

async function publishSetAt(snapshotBlock){
    const rows = await indexerQuery(
        'SELECT capability, signing_pubkey, source, amount FROM capability_snapshots ' +
        "WHERE snapshot_block = ? AND capability IN ('oracle_publish', 'archive_publish') " +
        'ORDER BY capability, signing_pubkey, source', [snapshotBlock]
    );
    return rows.map((row) => [row.capability, String(row.signing_pubkey).slice(0, 12),
        String(row.source).slice(0, 16), String(row.amount)]);
}

module.exports = {
    startVenue, startHub, stopHub, stopVenue, settleVenue, createCheckpointSet,
    seedCapabilities, seedBridgeRows, indexedCycle, publishSetAt
};

