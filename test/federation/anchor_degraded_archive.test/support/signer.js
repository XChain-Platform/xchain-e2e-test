/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 *********************************************************************/

'use strict';

const assert = require('assert');
const path   = require('path');
const { encode: wifEncode } = require('wif');

const CryptoNetworks = require('../../../../src/crypto_networks');
const { loadHubModule } = require('../../../helpers/multiValidatorHubHelper');
const { stageSignerFiles } = require('../../../helpers/core/staged_signer');
const { S } = require('./state');

// The staged production signer, exactly as anchorAcceptance stages it: the
// module an operator installs in ~/hub-signer, loaded through the hub's REAL
// signer-loader, driving the sdk two-phase P2SH pipeline. A walletSign-only
// hook would skip the phase-2 reveal leg, which is where the 2026-06-11
// mainnet shakedown bug hid. Staged once and reused by every federation.
// Every variable the signer contract sets, restored at teardown: a later suite in the
// same mocha process would otherwise boot its hubs on this suite's spent wallet.
const SIGNER_ENV = ['DOGE_NETWORK', 'DOGE_ADDRESS', 'DOGE_WIF', 'DOGE_ENCODER_URL', 'HUB_SIGNER_MODULE'];

function restoreSignerEnv(){
    const prior = S.priorSignerEnv || {};
    for (const name of SIGNER_ENV) {
        if (prior[name] === undefined) delete process.env[name];
        else process.env[name] = prior[name];
    }
    S.priorSignerEnv = null;
}

function stageProductionSigner(addressInfo){
    if (!S.priorSignerEnv) S.priorSignerEnv = Object.fromEntries(SIGNER_ENV.map(name => [name, process.env[name]]));
    // os.tmpdir(), never __dirname: the e2e tree may sit on a Parallels share
    // where symlink creation is unreliable.
    S.signerDir = path.join(require('os').tmpdir(), 'xchain-degraded-archive-signer-' + process.pid);
    stageSignerFiles(S.signerDir);

    // The signer's .env contract via process env (dotenv never overrides an
    // existing var, and the WIF is never written to disk).
    const network = CryptoNetworks.getBitcoinJsNetwork(COIN + '-' + NETWORK);
    process.env.DOGE_NETWORK     = COIN + '-' + NETWORK;
    process.env.DOGE_ADDRESS     = addressInfo.address;
    process.env.DOGE_WIF         = wifEncode({
        version: network.wif, privateKey: Buffer.from(addressInfo.privateKey), compressed: true
    });
    process.env.DOGE_ENCODER_URL = 'http://' + (process.env.ENCODER_URL || 'localhost') + ':' +
                                   (process.env.ENCODER_API_PORT || '3023');
    process.env.HUB_SIGNER_MODULE = path.join(S.signerDir, 'signer.js');

    const { loadSignerHooks } = loadHubModule('src/lib/signer_loader.js');
    const hooks = loadSignerHooks(process.env);
    assert.ok(hooks && hooks.broadcastFn, 'signer-loader wired the example signer\'s broadcast hook');
    return hooks;
}

module.exports = { stageProductionSigner, restoreSignerEnv };
