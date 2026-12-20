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

// The signer's .env contract, via process env (dotenv never overrides
// existing vars, and the WIF is never written to disk).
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

function exportSignerEnv(addressInfo, options){
    if (!S.priorSignerEnv) S.priorSignerEnv = Object.fromEntries(SIGNER_ENV.map(name => [name, process.env[name]]));
    const coin = options.coin || global.COIN;
    const networkName = options.network || global.NETWORK;
    const network = CryptoNetworks.getBitcoinJsNetwork(coin + '-' + networkName);
    process.env.DOGE_NETWORK     = coin + '-' + networkName;
    process.env.DOGE_ADDRESS     = addressInfo.address;
    process.env.DOGE_WIF         = wifEncode({
        version: network.wif, privateKey: Buffer.from(addressInfo.privateKey), compressed: true
    });
    process.env.DOGE_ENCODER_URL = 'http://' + (process.env.ENCODER_URL || 'localhost') + ':' +
                                   (process.env.ENCODER_API_PORT || '3023');
    process.env.HUB_SIGNER_MODULE = path.join(S.signerDir, 'signer.js');
}

// Stage the hub's reference signer, loaded via HUB_SIGNER_MODULE through the
// hub's REAL signer-loader boot path.
function stageProductionSigner(addressInfo, options = {}){
    // os.tmpdir(), NOT __dirname: the e2e tree may live on a Parallels
    // share where symlink creation is unreliable; /tmp is always local.
    S.signerDir = path.join(require('os').tmpdir(), 'xchain-anchor-signer-' + process.pid);
    stageSignerFiles(S.signerDir);

    exportSignerEnv(addressInfo, options);

    const { loadSignerHooks } = loadHubModule('src/lib/signer_loader.js');
    const hooks = loadSignerHooks(process.env);
    assert.ok(hooks && hooks.broadcastFn, 'signer-loader wired the example signer\'s broadcast hook');
    return hooks;
}

module.exports = { stageProductionSigner, restoreSignerEnv };
