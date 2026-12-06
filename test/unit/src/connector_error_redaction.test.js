'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert');
const util = require('util');
const sinon = require('sinon');
const axios = require('axios');

const BlockchainConnector = require('../../../src/blockchain_connector');
const XChainEncoderConnector = require('../../../src/XChainEncoderConnector');
const XChainHubConnector = require('../../../src/XChainHubConnector');
const XChainIndexerConnector = require('../../../src/XChainIndexerConnector');
const { getLogger } = require('../../../src/lib/logger');

const API_SECRET = 'SENTINEL-API-KEY';
const RPC_SECRET = 'SENTINEL-RPC-PASSWORD';

function axiosFailure(headerName, headerValue) {
    return new axios.AxiosError(
        'connect ECONNREFUSED',
        'ECONNREFUSED',
        { method: 'post', url: '/rpc', headers: { [headerName]: headerValue } },
        { _header: `POST /rpc HTTP/1.1\r\n${headerName}: ${headerValue}\r\n` }
    );
}

function captureConsole() {
    const calls = [];
    for (const method of ['debug', 'log', 'warn', 'error']) {
        sinon.stub(console, method).callsFake((...args) => calls.push(args));
    }
    return () => util.inspect(calls, { depth: 10 });
}

function assertRedacted(output, secret) {
    assert.ok(!output.includes(secret), 'console output contained the sentinel credential');
    assert.match(output, /ECONNREFUSED/, 'console output lost the safe transport detail');
}

describe('credential-bearing connector error logs', function () {
    let post;
    beforeEach(function () {
        post = sinon.stub(axios, 'post');
    });
    afterEach(function () {
        sinon.restore();
        delete process.env.HUB_API_KEY;
        delete process.env.HUB_CONFIG_SECRETS_API_KEY;
    });

    it('redacts encoder and indexer API keys', async function () {
        const output = captureConsole();
        post.rejects(axiosFailure('x-api-key', API_SECRET));
        const encoder = new XChainEncoderConnector('127.0.0.1', 1, API_SECRET);
        await assert.rejects(() => encoder.createTx([], '', [], '', '', 0));
        const indexer = new XChainIndexerConnector('127.0.0.1', 2, API_SECRET);
        assert.strictEqual(await indexer.call('health', {}), null);
        assert.strictEqual(post.firstCall.args[2].headers['x-api-key'], API_SECRET);
        assert.strictEqual(post.secondCall.args[2].headers['x-api-key'], API_SECRET);
        assertRedacted(output(), API_SECRET);
    });

    it('redacts the hub credential-tier API key', async function () {
        process.env.HUB_CONFIG_SECRETS_API_KEY = API_SECRET;
        const output = captureConsole();
        post.rejects(axiosFailure('x-api-key', API_SECRET));
        const hub = new XChainHubConnector(['http://127.0.0.1:3']);
        const result = await hub['_call']({ method: 'getallconfigs', params: { include_secrets: true } });
        assert.strictEqual(result, null);
        assert.strictEqual(post.firstCall.args[2].headers['x-api-key'], API_SECRET);
        assertRedacted(output(), API_SECRET);
    });

    it('redacts node RPC Basic credentials on both logged reads', async function () {
        const auth = 'Basic ' + Buffer.from(`rpcuser:${RPC_SECRET}`).toString('base64');
        const output = captureConsole();
        post.rejects(axiosFailure('Authorization', auth));
        const node = new BlockchainConnector('127.0.0.1', 4, 'rpcuser', RPC_SECRET);
        await assert.rejects(() => node.getTransactionHex('txid'));
        await assert.rejects(() => node.getFeePerKilobyte(6));
        assert.strictEqual(post.firstCall.args[2].headers.Authorization, auth);
        assert.strictEqual(post.secondCall.args[2].headers.Authorization, auth);
        assertRedacted(output(), RPC_SECRET);
        assert.ok(!output().includes(auth), 'console output contained the Basic credential');
    });

    it('redacts an axios error nested in a cause chain', function () {
        const output = captureConsole();
        const wrapper = new Error('request failed', { cause: axiosFailure('x-api-key', API_SECRET) });
        getLogger('connector').error(wrapper);
        assertRedacted(output(), API_SECRET);
    });
});
