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
const mariadb = require('mariadb');
const { S, STANDING_HUB_DB, indexerQuery } = require('./state.test');

const TABLES = ['anchor_root_batches', 'anchor_root_rows'];

function insertSql(table, row){
    const columns = Object.keys(row).filter((name) =>
        name !== 'id' && name !== 'created_at' && name !== 'updated_at');
    assert.ok(columns.length > 0 && columns.every((name) => /^[a-z][a-z0-9_]*$/.test(name)),
        table + ' returned safe column names');
    return {
        sql: 'INSERT IGNORE INTO ' + table + ' (' + columns.map((name) => '`' + name + '`').join(',') +
            ') VALUES (' + columns.map(() => '?').join(',') + ')',
        params: columns.map((name) => row[name])
    };
}

async function copyRows(rows, query, table){
    for(const row of rows){
        const insert = insertSql(table, row);
        await query(insert.sql, insert.params);
    }
}

async function sourceRows(table, rowRoot){
    return S.hub.db.doQuery('SELECT * FROM ' + table + ' WHERE network = ? AND row_root = ?',
        ['regtest', rowRoot]);
}

async function mirrorRootForReadApis(rowRoot){
    const byTable = {};
    for(const table of TABLES) byTable[table] = await sourceRows(table, rowRoot);
    assert.strictEqual(byTable.anchor_root_batches.length, 1, 'one root batch is available to mirror');
    assert.ok(byTable.anchor_root_rows.length > 0, 'root leaf rows are available to mirror');

    for(const table of TABLES){
        await copyRows(byTable[table], indexerQuery, table);
    }

    assert.ok(STANDING_HUB_DB.user && STANDING_HUB_DB.password,
        'standing hub DB credentials are required to exercise the hub read API');
    await copyIntoSchema(STANDING_HUB_DB, byTable);
    // A self-synced explorer reads its own <indexer DB>_HubMirror schema, filled from the standing
    // hub's stream, which never carries this in-process hub's rows. A co-located rail has none.
    const explorerMirror = Object.assign({}, STANDING_HUB_DB, {
        database: process.env.ANCHOR_ROW_ROOT_EXPLORER_MIRROR_DB || indexerDatabase.dbName + '_HubMirror'
    });
    await copyIntoSchema(explorerMirror, byTable, true);
}

async function copyIntoSchema(target, byTable, optional = false){
    let connection;
    try {
        connection = await mariadb.createConnection(target);
    } catch(error){
        if(optional && error && error.code === 'ER_BAD_DB_ERROR') return;
        throw error;
    }
    try {
        for(const table of TABLES){
            await copyRows(byTable[table], (sql, params) => connection.query(sql, params), table);
        }
    } finally {
        await connection.end();
    }
}

module.exports = { mirrorRootForReadApis };

