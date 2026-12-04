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

const assert = require('node:assert');
const sinon = require('sinon');
const axios = require('axios');
const loggerModule = require('../../../src/lib/logger');
const { getLogger } = loggerModule;

describe('connector logger nested secret boundary', function () {
    afterEach(() => sinon.restore());

    it('redacts Axios errors nested in fields objects', function () {
        const secret = 'nested-api-secret';
        const error = new axios.AxiosError('failed', 'ERR_TEST', {
            headers: { 'x-api-key': secret }, url: '/rpc',
        });
        const write = sinon.stub(console, 'warn');
        getLogger('connector').warn('request failed', { error });
        assert.ok(!JSON.stringify(write.firstCall.args).includes(secret));
    });

    it('redacts URL userinfo strings beside transport fields', function () {
        const secret = 'nested-userinfo-secret';
        const write = sinon.stub(console, 'warn');
        getLogger('connector').warn('request failed', {
            url: `http://user:${secret}@127.0.0.1:1/`, request: { path: '/' },
        });
        assert.ok(!JSON.stringify(write.firstCall.args).includes(secret));
    });

    it('drives every logger factory exported by the production logger module', function () {
        const writes = ['debug', 'log', 'warn', 'error'].map((level) => sinon.stub(console, level));
        const factories = Object.entries(loggerModule).filter(([name, value]) =>
            typeof value === 'function' && /^(?:get|create).*Logger$/i.test(name));
        assert.ok(factories.length > 0);
        for (const [factoryName, factory] of factories) {
            const logger = factory('registry-test');
            const levels = Object.entries(logger).filter(([name, value]) =>
                typeof value === 'function' && /^(debug|info|warn|error|trace|fatal)$/.test(name));
            assert.ok(levels.length > 0, factoryName);
            for (const [level, write] of levels) {
                const secret = `e2e-${factoryName}-${level}-registry-secret`;
                write(`request http://user:${secret}@127.0.0.1/ failed`, { api_key: secret });
                assert.ok(!JSON.stringify(writes.flatMap((stub) => stub.args)).includes(secret), `${factoryName}.${level}`);
            }
        }
    });
});
