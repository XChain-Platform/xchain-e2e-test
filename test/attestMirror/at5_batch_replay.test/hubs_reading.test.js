'use strict'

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
 **********************************************************************/

// The hubs reading and the DOGE reconcile-indexer wiring.

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const { queryVenueDb } = require('../helpers/mirrorDrillFixture')
const { jsonSafe } = require('../helpers/mirrorDrillWaits')
const { readHubsReading } = require('../helpers/hubsReading')
const { buildAt5DogeIndexerConfig } = require('../helpers/at5ResponseProvider')


// True once a hub other than the window's publishers shows it learned the window
// landed: a `landed` marker for it, or a chain reconcile that found a landed window.
// The same rule the platform's judge-attest-reconcile.js grades; this only decides
// when the reading is worth keeping.
function reconcileSeen (reading, windowStart) {
    const forWindow = (entry) => entry.markers.filter((m) => m.window_start === Number(windowStart))
    const publishers = reading.filter((e) => forWindow(e).some((m) => m.status === 'intent' || m.status === 'sent'))
    const others = reading.filter((e) => !publishers.includes(e))
    return others.length > 0 && others.every((e) => forWindow(e).some((m) => m.status === 'landed') ||
        Number((e.stats || {}).chainReconcileLandedWindows) > 0)
}

/**
 * AQ-ACC's hub reading, taken while the venue is still up because it dies with the
 * leg: each hub's batch publisher stats (from its `health` answer) and its markers,
 * polled for up to ten minutes until a non-publishing hub shows it saw the landed
 * window, then written as `at5-hubs-reading.json` beside the venue logs. It never
 * fails the case: the leg's own assertions stay the verdict, and the reading is
 * judged afterwards from the uploaded logs.
 */
async function recordHubsReading (venue, marker, readMarkers, nudgeDoge) {
    const dir = process.env.ATTEST_VENUE_LOG_DIR
    if (!dir) return
    const file = path.join(dir, 'at5-hubs-reading.json')
    try {
        let reading = []
        const deadline = Date.now() + 10 * 60 * 1000
        do {
            await nudgeDoge()
            reading = await readHubsReading(venue.hubs, await readMarkers())
            fs.writeFileSync(file, JSON.stringify(reading, null, 2) + '\n')
            if (reconcileSeen(reading, marker.window_start)) break
            await new Promise((resolve) => setTimeout(resolve, 15000))
        } while (Date.now() < deadline)
        console.log('AT5 READING: hubs reading for window ' + marker.window_start + ' written to ' + file +
            ' (reconcile seen: ' + reconcileSeen(reading, marker.window_start) + '): ' + JSON.stringify(reading))
    } catch (e) {
        console.log('AT5 READING: could not take the hubs reading: ' + (e && e.message))
    }
}

// A previous-version hub has no local write for node-local keys: it proposes the
// config through consensus, a non-leader refuses it, and a leader's round is
// rejected by current hubs, which never accept node-local keys from a round. The
// current hub writes those keys to its own database before it proposes anything,
// so this does the same for a hub that refused as a non-leader. The per-hub
// database check that follows still decides whether the config arrived.
const NOT_LEADER = /Not the leader for seq/

function configRows (config) {
    const rows = []
    for (const [coin, networks] of Object.entries(config)) {
        for (const [network, modules] of Object.entries(networks)) {
            for (const [module, params] of Object.entries(modules)) {
                for (const [name, value] of Object.entries(params)) rows.push([coin, network, module, name, String(value)])
            }
        }
    }
    return rows
}

async function writeLocalConfig (venue, hub, config) {
    for (const row of configRows(config)) {
        await queryVenueDb(venue, hub.dbName,
            'INSERT INTO configs (coin, network, module, param_name, param_value) VALUES (?, ?, ?, ?, ?) ' +
            'ON DUPLICATE KEY UPDATE param_value = VALUES(param_value), updated_at = NOW()', row)
    }
}

async function sendConfigToHub (venue, hub, config) {
    const result = await hub.connector['_call']({
        jsonrpc: '2.0', id: Date.now(), method: 'updateconfig',
        params: { config: config },
    })
    if (!(result && NOT_LEADER.test(String(result.error || '')))) return result
    await writeLocalConfig(venue, hub, config)
    console.log('AT5: hub ' + hub.index + ' refused updateconfig as a non-leader (' + result.error +
        '); wrote the node-local indexer config to its own database instead')
    return { status: 'success', refusal: result.error }
}

/**
 * Point every publisher hub at the attached DOGE venue indexer through its
 * public updateconfig RPC. Indexer hosts and ports are node-local hub config,
 * so every hub must receive the coordinate directly. The attached reader does
 * not exist until after the owner hubs start, so this coordinate cannot be part
 * of hubExtraEnv. Waiting for every hub database proves the local writes landed
 * before a response window can close and ask the chain what already landed.
 */
async function configureDogeReconcileIndexer (venue, dogeVenue) {
    const indexer = dogeVenue && dogeVenue.indexers && dogeVenue.indexers[0]
    assert.ok(indexer && indexer.apiUrl, 'AT5: attached DOGE venue has no indexer API coordinate')
    const config = buildAt5DogeIndexerConfig(indexer.apiUrl, venue.network)
    const moduleConfig = config.dogecoin[venue.network]['xchain-indexer']
    const refused = []
    for (const hub of venue.hubs) {
        const result = await sendConfigToHub(venue, hub, config)
        if (!result || String(result.status) !== 'success') refused.push({ hub: hub.index, result })
    }
    assert.deepStrictEqual(refused, [],
        'AT5: hub(s) refused the attached DOGE indexer config: ' + jsonSafe(refused))

    const deadline = Date.now() + 60_000
    let missing = venue.hubs.map((hub) => hub.index)
    while (missing.length > 0 && Date.now() < deadline) {
        missing = []
        for (const hub of venue.hubs) {
            const rows = await queryVenueDb(venue, hub.dbName,
                'SELECT param_name, param_value FROM configs ' +
                'WHERE coin = ? AND network = ? AND module = ?',
                ['dogecoin', venue.network, 'xchain-indexer'])
            const config = Object.fromEntries(rows.map((row) => [String(row.param_name), String(row.param_value)]))
            if (config.host !== moduleConfig.host || config.port !== moduleConfig.port) missing.push(hub.index)
        }
        if (missing.length > 0) await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.deepStrictEqual(missing, [],
        'AT5: attached DOGE indexer config did not reach hub(s) ' + missing.join(', '))
    console.log('AT5: attached DOGE venue indexer configured on all ' + venue.hubs.length +
        ' publisher hubs for chain reconcile')
}

module.exports = { reconcileSeen, recordHubsReading, configureDogeReconcileIndexer, sendConfigToHub }
