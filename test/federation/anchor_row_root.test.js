/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict';

const ROOT_GATE = 'XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION';
const FOLD_GATE = 'XC_ANCHOR_FOLD_REGTEST_ACTIVATION';
const prior = { root: process.env[ROOT_GATE], fold: process.env[FOLD_GATE] };
const required = process.env.E2E_REQUIRE_FEDERATION === '1';

if(required){
    process.env[ROOT_GATE] = '0';
    process.env[FOLD_GATE] = '0';
}

require('../helpers/bridgeFederationSetup').request();
const scenario = required ? require('./anchor_row_root.test/scenario.test') : null;

function restoreGates(){
    if(prior.root === undefined) delete process.env[ROOT_GATE];
    else process.env[ROOT_GATE] = prior.root;
    if(prior.fold === undefined) delete process.env[FOLD_GATE];
    else process.env[FOLD_GATE] = prior.fold;
}

(required ? describe : describe.skip)('ANCHOR v3 row-root federation rail', function () {
    this.timeout(20 * 60 * 1000);
    if(scenario){
        scenario.installHooks(restoreGates);
        scenario.register();
    } else {
        it('requires an explicitly reserved federation venue', function () {});
    }
});

