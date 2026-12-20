/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict';

const path = require('path');

const S = {
    snapshotBlock: null, hubDb: null, mvh: null, hub: null, identity: null,
    checkpointEngine: null, weightSeed: null, signerDir: null, signerHooks: null,
    broadcasts: [], rewards: [], goodTransferId: null, badTransferId: null
};

const SERVICE_ENDPOINTS = {
    hubHost: process.env.HUB_URL || process.env.HUB_API_HOST || '127.0.0.1',
    hubPort: process.env.HUB_PORT || '10000',
    hubKey: process.env.HUB_API_KEY || '',
    explorerHost: process.env.EXPLORER_URL || '127.0.0.1',
    explorerPort: process.env.EXPLORER_API_PORT || '18080'
};
const STANDING_HUB_DB = {
    host: process.env.HUB_DB_HOST || '127.0.0.1',
    port: Number(process.env.HUB_DB_PORT || 3306),
    database: process.env.ANCHOR_ROW_ROOT_HUB_DB_NAME || process.env.HUB_SOURCE_DB_NAME || 'XChain_Hub',
    user: process.env.HUB_DB_USER,
    password: process.env.HUB_DB_PASS
};

const HUB_DB_NAME = 'xchain-anchor-row-root-' + process.pid;
const PLATFORM_ROOT = path.resolve(__dirname, '../../../..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function indexerQuery(sql, params){
    const connection = await indexerDatabase.getConnection();
    try { return await connection.query(sql, params); }
    finally { await connection.release(); }
}

module.exports = {
    S, HUB_DB_NAME, PLATFORM_ROOT, SERVICE_ENDPOINTS, STANDING_HUB_DB, sleep, indexerQuery
};

