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
const sinon  = require('sinon');
const axios  = require('axios');

const RegtestMinerConnector = require('../../../src/regtest_miner_connector');

const URL  = 'localhost';
const PORT = 18444;

let connector;
let axiosPostStub;

function setupConnector() {
    axiosPostStub = sinon.stub(axios, 'post');
    connector = new RegtestMinerConnector(URL, PORT);
}

function teardownConnector() {
    sinon.restore();
    delete global.nodeConnector;
}

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('constructor', function () {
        it('builds the URL as http://{url}:{port}', function () {
            assert.strictEqual(connector.url, `http://${URL}:${PORT}`);
        });

        it('stores port', function () {
            assert.strictEqual(connector.port, PORT);
        });

        it('sends no auth header by default (two-arg construction unchanged)', async function () {
            assert.deepStrictEqual(connector.reqConfig, {});
            axiosPostStub.resolves({ data: { result: 'pong' } });
            await connector.sendFunds('addr', 1);
            assert.deepStrictEqual(axiosPostStub.firstCall.args[2], {});
        });

        it('attaches the x-api-key header to every request when a key is configured', async function () {
            const keyed = new RegtestMinerConnector(URL, PORT, 'secret-key');
            assert.deepStrictEqual(keyed.reqConfig, { headers: { 'x-api-key': 'secret-key' } });
            axiosPostStub.resolves({ data: { result: 'ok' } });
            await keyed.generateBlocks(1);
            assert.deepStrictEqual(axiosPostStub.firstCall.args[2], { headers: { 'x-api-key': 'secret-key' } });
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('ping', function () {
        it('returns true when response.data.result.ready is true', async function () {
            // ping() gates on result.ready (the df6a8f7 readiness gate), not bare
            // result truthiness, so a cold-start miner whose port listens before the
            // wallet is funded is not reported ready.
            axiosPostStub.resolves({ data: { result: { ready: true } } });
            const result = await connector.ping();
            assert.strictEqual(result, true);
        });

        it('returns false when response.data.result is falsy', async function () {
            axiosPostStub.resolves({ data: { result: null } });
            const result = await connector.ping();
            assert.strictEqual(result, false);
        });

        it('returns false when response.data is missing result', async function () {
            axiosPostStub.resolves({ data: {} });
            const result = await connector.ping();
            assert.strictEqual(result, false);
        });

        it('returns false when axios throws', async function () {
            axiosPostStub.rejects(new Error('connection refused'));
            const result = await connector.ping();
            assert.strictEqual(result, false);
        });

        it('sends JSON-RPC ping payload to the correct URL', async function () {
            axiosPostStub.resolves({ data: { result: 'pong' } });
            await connector.ping();

            const [url, data] = axiosPostStub.firstCall.args;
            assert.strictEqual(url, connector.url);
            assert.strictEqual(data.jsonrpc, '2.0');
            assert.strictEqual(data.method, 'ping');
            assert.strictEqual(data.id, 1);
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('ping', function () {
        // Without a per-request cap a miner that accepts the socket and never
        // answers left the readiness probe pending forever, so waitForReady's
        // advertised timeout bounded nothing and a hung miner stalled CI.
        it('bounds the readiness probe with a request timeout', async function () {
            axiosPostStub.resolves({ data: { result: { ready: true } } });
            await connector.ping();
            const cfg = axiosPostStub.firstCall.args[2];
            assert.strictEqual(typeof cfg.timeout, 'number');
            assert.ok(cfg.timeout > 0);
        });

        it('does not add the timeout to the shared reqConfig other methods use', async function () {
            axiosPostStub.resolves({ data: { result: { ready: true } } });
            await connector.ping();
            assert.deepStrictEqual(connector.reqConfig, {});
        });

        it('keeps the api key alongside the timeout when one is configured', async function () {
            const keyed = new RegtestMinerConnector(URL, PORT, 'secret-key');
            axiosPostStub.resolves({ data: { result: { ready: true } } });
            await keyed.ping();
            const cfg = axiosPostStub.firstCall.args[2];
            assert.deepStrictEqual(cfg.headers, { 'x-api-key': 'secret-key' });
            assert.strictEqual(typeof cfg.timeout, 'number');
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('waitForReady', function () {
        it('returns true as soon as the miner reports ready', async function () {
            sinon.stub(connector, 'ping').resolves(true);
            assert.strictEqual(await connector.waitForReady(1000, 100), true);
        });

        // The loop used to sleep a full intervalMs after the last failed ping, so
        // every call overshot its own deadline by up to one whole interval and the
        // number the caller passed was never the bound it advertised.
        it('never sleeps past the remaining budget', async function () {
            sinon.stub(connector, 'ping').resolves(false);
            const slept = [];
            sinon.stub(connector, 'sleep').callsFake(async (ms) => { slept.push(ms); });

            assert.strictEqual(await connector.waitForReady(50, 1000), false);

            assert.ok(slept.length > 0, 'expected at least one clamped sleep');
            assert.ok(slept.every((ms) => ms <= 50), 'slept past the 50ms budget: ' + slept.join(','));
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('sendFunds', function () {
        const ADDRESS = 'bcrt1qtest';
        const AMOUNT  = 1.5;
        const TX_HASH = 'txhash123';

        it('sends the correct JSON-RPC payload', async function () {
            axiosPostStub.resolves({ data: { result: TX_HASH } });

            await connector.sendFunds(ADDRESS, AMOUNT);

            const [url, data] = axiosPostStub.firstCall.args;
            assert.strictEqual(url, connector.url);
            assert.strictEqual(data.jsonrpc, '2.0');
            assert.strictEqual(data.method, 'send_funds');
            assert.strictEqual(data.id, 1);
            assert.deepStrictEqual(data.params, { address: ADDRESS, amount: AMOUNT });
        });

        it('returns result when present', async function () {
            axiosPostStub.resolves({ data: { result: TX_HASH } });
            const result = await connector.sendFunds(ADDRESS, AMOUNT);
            assert.strictEqual(result, TX_HASH);
        });

        // A missing result is contract failure: every controller method answers
        // with a defined success payload, so an absent one means the miner never
        // confirmed the operation. It used to return null and read as success.
        it('throws when result is missing', async function () {
            axiosPostStub.resolves({ data: {} });
            await assert.rejects(() => connector.sendFunds(ADDRESS, AMOUNT), /returned no result/);
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('setMiningTime', function () {
        it('sends the correct JSON-RPC payload', async function () {
            axiosPostStub.resolves({ data: { result: true } });

            await connector.setMiningTime(5000, 2000);

            const [url, data] = axiosPostStub.firstCall.args;
            assert.strictEqual(url, connector.url);
            assert.strictEqual(data.method, 'set_mining_time');
            assert.deepStrictEqual(data.params, { max_time: 5000, tx_added_time: 2000 });
        });

        it('returns result when present', async function () {
            axiosPostStub.resolves({ data: { result: 'ok' } });
            const result = await connector.setMiningTime(1000, 500);
            assert.strictEqual(result, 'ok');
        });

        // A missing result is contract failure: every controller method answers
        // with a defined success payload, so an absent one means the miner never
        // confirmed the operation. It used to return null and read as success.
        it('throws when result is missing', async function () {
            axiosPostStub.resolves({ data: {} });
            await assert.rejects(() => connector.setMiningTime(1000, 500), /returned no result/);
        });

        it('throws when the controller returns an {error} body instead of "ok" (uuid:24c35056)', async function () {
            // The regtest-miner controller reports rejected input as
            // {error: "..."} rather than throwing an HTTP error; that body is
            // truthy, so a plain truthiness check would previously read it as
            // success. The connector must inspect it and throw.
            axiosPostStub.resolves({ data: { result: { error: 'Mining times too small. Minimum is 1000ms.' } } });
            await assert.rejects(
                () => connector.setMiningTime(500, 500),
                /Mining times too small/
            );
        });
    });
});

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('setDefaultMiningTime', function () {
        it('sends the correct JSON-RPC payload with empty params', async function () {
            axiosPostStub.resolves({ data: { result: true } });

            await connector.setDefaultMiningTime();

            const [url, data] = axiosPostStub.firstCall.args;
            assert.strictEqual(url, connector.url);
            assert.strictEqual(data.method, 'set_default_mining_time');
            assert.deepStrictEqual(data.params, {});
        });

        it('returns result when present', async function () {
            axiosPostStub.resolves({ data: { result: 'default' } });
            const result = await connector.setDefaultMiningTime();
            assert.strictEqual(result, 'default');
        });

        // A missing result is contract failure: every controller method answers
        // with a defined success payload, so an absent one means the miner never
        // confirmed the operation. It used to return null and read as success.
        it('throws when result is missing', async function () {
            axiosPostStub.resolves({ data: {} });
            await assert.rejects(() => connector.setDefaultMiningTime(), /returned no result/);
        });
    });
});

// setmocktime is a NODE-level control that the connector normally reaches
// through the miner, because some installs do not publish the node RPC port.
// Miner sidecars older than set_mock_time answer "Method not found", and a
// long-lived venue routinely runs one chain's miner behind another's, which
// would silently make every clock-driven drill family single-chain.
describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('setMockTime node fallback', function () {

        it('uses the miner when it implements set_mock_time', async function () {
            axiosPostStub.resolves({ data: { result: 'ok' } });
            let nodeCalls = 0;
            const bound = new RegtestMinerConnector(URL, PORT, null,
                { ['_rpc']: async () => { nodeCalls++; return null } });
            const result = await bound.setMockTime(1785126915);
            assert.strictEqual(result, 'ok');
            assert.strictEqual(nodeCalls, 0, 'a capable miner must not be bypassed');
            assert.strictEqual(axiosPostStub.firstCall.args[1].method, 'set_mock_time');
        });

        it('falls back to the node RPC when the miner has no set_mock_time', async function () {
            axiosPostStub.resolves({ data: { error: 'Method not found - set_mock_time' } });
            const seen = [];
            const ambient = [];
            const bound = new RegtestMinerConnector(URL, PORT, null,
                { ['_rpc']: async (m, a) => { seen.push([m, a]); return null } });
            global.nodeConnector = { ['_rpc']: async (m, a) => { ambient.push([m, a]); return null } };
            await bound.setMockTime('1785126915');
            assert.deepStrictEqual(seen, [['setmocktime', [1785126915]]],
                'the timestamp must reach the node as a NUMBER, whatever the caller passed');
            assert.deepStrictEqual(ambient, [], 'the ambient node must not receive this miner\'s clock pin');
        });

        it('rethrows a miner REFUSAL rather than routing around it', async function () {
            // Mainnet refusal, bad input: the miner understood the call and said no.
            // Falling back here would drive a node the miner deliberately protected.
            axiosPostStub.resolves({ data: { error: 'refused: mainnet' } });
            let nodeCalls = 0;
            const bound = new RegtestMinerConnector(URL, PORT, null,
                { ['_rpc']: async () => { nodeCalls++; return null } });
            await assert.rejects(() => bound.setMockTime(1), /refused: mainnet/);
            assert.strictEqual(nodeCalls, 0);
        });

        it('keeps the miner error when no node connector is available', async function () {
            axiosPostStub.resolves({ data: { error: 'Method not found - set_mock_time' } });
            let ambientCalls = 0;
            global.nodeConnector = { ['_rpc']: async () => { ambientCalls++; return null } };
            await assert.rejects(() => connector.setMockTime(1), /Method not found/);
            assert.strictEqual(ambientCalls, 0, 'an unbound miner must ignore the ambient node');
        });
    });
});

// A miner started with MINER_API_KEY answers a missing or wrong key with HTTP 401
// and an {error} body. Axios rejects on any non-2xx, so the connector must read
// that body itself or the caller sees only a bare status-code message.
function httpRefusal(status, data) {
    return Object.assign(new Error('Request failed with status code ' + status), {
        response: { status, data },
    });
}

describe('RegtestMinerConnector', function () {
    beforeEach(setupConnector);
    afterEach(teardownConnector);
    describe('non-2xx refusals', function () {

        it('names the miner refusal and MINER_API_KEY on a 401 from any control call', async function () {
            axiosPostStub.rejects(httpRefusal(401, { error: 'Unauthorized: missing or invalid X-API-Key' }));
            const auth = /refused generate_blocks: Unauthorized: missing or invalid X-API-Key.*MINER_API_KEY/;
            await assert.rejects(() => connector.generateBlocks(1), auth);
            await assert.rejects(() => connector.sendFunds('addr', 1), /refused send_funds: Unauthorized.*MINER_API_KEY/);
            await assert.rejects(() => connector.pauseMining(), /refused pause_mining: Unauthorized.*MINER_API_KEY/);
        });

        it('names the status without the key hint on a non-401 refusal', async function () {
            axiosPostStub.rejects(httpRefusal(502, {}));
            await assert.rejects(() => connector.setIdleMineInterval(0), (err) => {
                assert.match(err.message, /refused set_idle_mine_interval: HTTP 502/);
                assert.doesNotMatch(err.message, /MINER_API_KEY/);
                return true;
            });
        });

        it('names the refusal on a non-2xx status read, through getIdleMineInterval too', async function () {
            axiosPostStub.rejects(httpRefusal(503, { error: 'Service Unavailable' }));
            await assert.rejects(() => connector.getStatus(), (err) => {
                assert.match(err.message, /refused status: Service Unavailable/);
                assert.doesNotMatch(err.message, /MINER_API_KEY/);
                assert.strictEqual(err.response.status, 503);
                return true;
            });
            await assert.rejects(() => connector.getIdleMineInterval(), /refused status: Service Unavailable/);
        });

        it('rethrows a responseless failure unchanged', async function () {
            const dead = new Error('connect ECONNREFUSED 127.0.0.1:18444');
            axiosPostStub.rejects(dead);
            await assert.rejects(() => connector.resumeMining(), (err) => err === dead);
        });

        it('fails setMockTime loudly on a 401 instead of falling back to the node', async function () {
            axiosPostStub.rejects(httpRefusal(401, { error: 'Unauthorized: missing or invalid X-API-Key' }));
            let nodeCalls = 0;
            const bound = new RegtestMinerConnector(URL, PORT, null,
                { ['_rpc']: async () => { nodeCalls++; return null } });
            await assert.rejects(() => bound.setMockTime(1), /refused set_mock_time: Unauthorized.*MINER_API_KEY/);
            assert.strictEqual(nodeCalls, 0, 'a key mismatch must not be routed around');
        });
    });
});
