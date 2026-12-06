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
 * E2E integration: capability staking across a multi-validator hub set
 *
 * Boots N=3 in-process XChainHub validators (MultiValidatorHub) and drives
 * the capability subsystem end-to-end:
 *   - startCapabilities() loads a HUB_CAPABILITY_CONFIG-shaped JSON
 *   - per-capability self-tests pass once the config blocks are present
 *   - qualification gates strictly at each capability's MIN_STAKE threshold
 *   - a zero-stake validator fails closed (qualifies for nothing)
 *
 * Guards against the regressions fixed in xchain-hub:
 *   - startCapabilities being unwired (capability subsystem dormant)
 *   - self-tests failing "config missing" with no config source
 *   - qualification defaulting to a 0 threshold instead of failing closed
 *
 * Self-provisions its MariaDB (startDisposableHubDb), so it skips only where
 * Docker is absent (same gate as the rest of the L2 suites).
 ********************************************************************/

'use strict';

const dotenv = require('dotenv');
dotenv.config({ quiet: true });

const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { MultiValidatorHub } = require('../helpers/multiValidatorHubHelper');
const { startDisposableHubDb } = require('../helpers/disposableHubDb');
const { waitFor, meshState }   = require('../helpers/consensusWait');
const { stageProductionSigner } = require('../federation/anchor_acceptance.test/support/signer');

const COUNT = 3;
const PEER_WAIT_MS = 8000;
// Deadline for the capability self-test poll below: the one-shot initial poll that
// writes self_test_ok is observable, so it is waited on rather than slept past.
const SELF_TEST_WAIT_MS = 30_000;
const CAP_NAMES = ['price', 'cross_chain', 'oracle_publish', 'attestation'];

// MIN_STAKE thresholds used by the test config.
//
// Every capability the canonical coins registry names carries a floor here, and
// full_node carries the canonical value because nothing in this suite exercises
// it: a hub refuses to start when a canonical capability has no configured
// floor, since an unconfigured one lets each indexer apply its own threshold and
// fork. The four in CAP_NAMES are the ones whose hub self-tests this suite drives.
const CAPS = {
    CAPABILITIES: {
        price:          { MIN_STAKE: '1000.00000000' },
        cross_chain:    { MIN_STAKE: '1000.00000000' },
        oracle_publish: { MIN_STAKE: '500.00000000'  },
        attestation:    { MIN_STAKE: '1000.00000000' },
        full_node:      { MIN_STAKE: '2000.00000000' }
    },
    price:          { sources: ['coingecko'], fiats: ['USD'] },
    cross_chain:    { chains: { BTC: { rpc: 'http://node:8332' } } },
    // A DOGE REGTEST address (version byte 0x6f, valid checksum; the registry EXPLORER
    // literal). The hub's oracle_publish self-test decodes doge_address against
    // HUB_NETWORK, so a mainnet 0x1e or DOGE-testnet 0x71 address fails on these hubs.
    oracle_publish: { doge_address: 'n1AvTJLLSA1NHamHd5KFj9mRn6BEcwnVbf', doge_wallet: '/data/.dogecoin/wallet.dat' }
};

let mvh;
let capsPath;
let db;
let dbSetup = null;
let signerEnv;

const SIGNER_ENV_KEYS = [
    'DOGE_NETWORK', 'DOGE_ADDRESS', 'DOGE_WIF', 'DOGE_ENCODER_URL',
    'DOGE_MAX_PUBLISH_FEE_SATS', 'DOGE_MAX_PHASE_FUNDING_SATS', 'HUB_SIGNER_MODULE'
];

function stageCapabilitySigner() {
    signerEnv = Object.fromEntries(SIGNER_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.DOGE_MAX_PUBLISH_FEE_SATS = '100000000';
    process.env.DOGE_MAX_PHASE_FUNDING_SATS = '100000000';
    stageProductionSigner({
        address: CAPS.oracle_publish.doge_address,
        privateKey: Buffer.alloc(32, 1)
    }, { coin: 'dogecoin', network: 'regtest' });
}

function restoreSignerEnv() {
    if (!signerEnv) return;
    for (const key of SIGNER_ENV_KEYS) {
        if (signerEnv[key] === undefined) delete process.env[key];
        else process.env[key] = signerEnv[key];
    }
}

// Was gated on HUB_DB_USER/HUB_DB_PASS being set, which nothing in CI sets,
// so this suite skipped itself on every venue and the live tier reported it
// as covered regardless. startDisposableHubDb self-provisions a throwaway
// MariaDB in Docker exactly as the rest of the L2 suites do, so the only
// remaining skip is a host with no Docker at all.
async function prepareCapabilityStakingDb() {
    this.timeout(180_000);
    if (!dbSetup) {
        dbSetup = (async function () {
            const disposable = await startDisposableHubDb();
            if (disposable) {
                capsPath = path.join(os.tmpdir(), 'mvh_caps_' + process.pid + '.json');
                fs.writeFileSync(capsPath, JSON.stringify(CAPS));
                stageCapabilitySigner();
            }
            return disposable;
        })();
    }
    db = await dbSetup;
    if (!db) { console.log('Skipping capability staking test: no env DB and Docker unavailable'); this.skip(); }
}

describe('MultiValidatorHub: capability staking', function () {
    this.timeout(180_000);
    before(prepareCapabilityStakingDb);

    it('boots ' + COUNT + ' validators that peer-connect', async function () {
        mvh = new MultiValidatorHub({ count: COUNT, basePort: 30000 });
        await mvh.start();
        // PEER_WAIT_MS is this case's DEADLINE, and the mesh being formed is
        // observable, so spend the window polling for it instead of sleeping it away.
        await waitFor(() => meshState(mvh), { timeoutMs: PEER_WAIT_MS });
        const peerCounts = mvh.hubs.map(h => h.peerManager ? h.peerManager.peers.size : 0);
        assert.ok(peerCounts.every(c => c >= COUNT - 1),
            'each hub should see ' + (COUNT - 1) + ' peers; got ' + peerCounts.join(','));
    });
});

describe('MultiValidatorHub: capability staking', function () {
    this.timeout(180_000);
    before(prepareCapabilityStakingDb);

    it('runs startCapabilities and passes every self-test once config is present', async function () {
        for (const hub of mvh.hubs) {
            await hub.startCapabilities(capsPath);
            // Stop the live stake poll so it can't overwrite the deterministic
            // stake levels asserted below.
            if (hub['_stakePollTimer']) clearInterval(hub['_stakePollTimer']);
            if (hub['_capabilityRecheckTimer']) clearInterval(hub['_capabilityRecheckTimer']);
        }
        // Every capability's self-test passing IS the assertion below, and each is a
        // row the one-shot initial poll writes, so wait for them rather than betting
        // 2s that the poll finished.
        const pubkey = mvh.getPubkeys()[0];
        await waitFor(async () => {
            let rows = [];
            try { rows = await mvh.hubs[0].capabilityRegistry.getOwnState(pubkey); }
            catch (internal) { rows = []; }
            const passing = CAP_NAMES.filter((cap) => {
                const row = rows.find((r) => r.capability === cap);
                return row && Number(row.self_test_ok) === 1;
            });
            return { ok: passing.length === CAP_NAMES.length, passing: passing };
        }, { timeoutMs: SELF_TEST_WAIT_MS });

        const state = await mvh.hubs[0].capabilityRegistry.getOwnState(pubkey);
        for (const cap of CAP_NAMES) {
            const row = state.find(r => r.capability === cap);
            assert.ok(row && Number(row.self_test_ok) === 1, cap + ' self-test should pass with config present');
        }
    });
});

describe('MultiValidatorHub: capability staking', function () {
    this.timeout(180_000);
    before(prepareCapabilityStakingDb);

    after(async function () {
        this.timeout(180_000);
        if (mvh) { await mvh.stop(); await mvh.dropDatabases(); }
        if (capsPath) { try { fs.unlinkSync(capsPath); } catch (internal) {} }
        if (db) await db.stop();
        restoreSignerEnv();
    });

    it('gates qualification strictly at each capability MIN_STAKE', async function () {
        const hub = mvh.hubs[0];
        const pubkey = mvh.getPubkeys()[0];
        const q = async () => {
            const rows = await hub.capabilityRegistry.getOwnState(pubkey);
            const m = {};
            for (const r of rows) m[r.capability] = Number(r.qualified) === 1;
            return m;
        };

        await hub.refreshOwnQualification('1500', 100);
        let m = await q();
        assert.ok(m.price && m.cross_chain && m.oracle_publish && m.attestation,
            'stake 1500 should qualify every capability');

        await hub.refreshOwnQualification('700', 101);
        m = await q();
        assert.ok(m.oracle_publish, 'stake 700 should qualify oracle_publish (>=500)');
        assert.ok(!m.price && !m.cross_chain && !m.attestation, 'stake 700 should NOT qualify the >=1000 capabilities');

        await hub.refreshOwnQualification('0', 102);
        m = await q();
        assert.ok(!m.price && !m.cross_chain && !m.oracle_publish && !m.attestation,
            'stake 0 should fail closed: no capability qualified');
    });
});
