'use strict'

/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 **********************************************************************
 * Settings of the row-root rolling-upgrade drill.
 ********************************************************************/

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const HUB_COUNT = 5
const PAYLOAD_LIMIT = 64 * 1024
const PRICE_ROWS = 500
const ANNOUNCE_RETRY_MS = 10 * 1000
const DOGE_CONFIRMATIONS = 3
const CHECKPOINT_INTERVAL_BLOCKS = 6

// One map for every hub and indexer child: the row-root form needs the fold gate as well.
const GATES = Object.freeze({
    XC_ANCHOR_ROW_ROOT_REGTEST_ACTIVATION: '0',
    XC_ANCHOR_FOLD_REGTEST_ACTIVATION: '0'
})

// The timers that would publish or adopt on their own are pushed out of the drill's reach,
// so every anchor comes from a flush the drill asked for and a follower cannot pick up the
// stuck bundle from the chain while the failure is being observed. The announce retry is
// short for the opposite reason: three of them fit inside the observation window.
const HUB_ENV = Object.freeze({
    // Keep the peer network-binding gate unarmed as on mainnet, so this drill exercises
    // the mainnet mixed-version path.
    REGTEST_ENVELOPE_NETWORK_BINDING_AT: 'off',
    P2P_MAX_PAYLOAD: String(PAYLOAD_LIMIT),
    ANCHOR_INTERVAL_MS: '600000000',
    ANCHOR_STARTUP_FLUSH_MS: '0',
    ANCHOR_RANK_WAKE_MS: '600000000',
    ANCHOR_ELECTION_TOLERANCE_BLOCKS: '100000',
    ANCHOR_ANNOUNCE_RETRY_MS: String(ANNOUNCE_RETRY_MS),
    XCHAIN_CONFIRMATIONS_DOGE: String(DOGE_CONFIRMATIONS),
    CHECKPOINT_CHAINS: 'BTC,DOGE',
    CHECKPOINT_POLL_MS: '3000',
    CHECKPOINT_CONFIRMATIONS: '2',
    CHECKPOINT_INTERVAL_BLOCKS: String(CHECKPOINT_INTERVAL_BLOCKS),
    // The other DOGE publishers stay off so each wallet pays only for anchors.
    ATTEST_BATCH_PUBLISH_ENABLED: 'false',
    ORACLE_PUBLISH_ENABLED: 'false',
    ROLLCALL_ENABLED: 'false'
})

function hubTree (name, raw) {
    const root = path.resolve(raw)
    assert.ok(fs.existsSync(path.join(root, 'xchain-hub', 'src', 'api.js')),
        'FAILED DRIVE (not a skip): ' + name + ' ' + root + ' has no xchain-hub/src/api.js')
    return root
}

const hubSource = (root) => path.join(root, 'xchain-hub')

// The capability an upgraded hub advertises before it opens a paged root round.
function advertisesRootProtocol (root) {
    const file = path.join(hubSource(root), 'src', 'peers', 'gossip', 'upkeep.js')
    return fs.existsSync(file) && /anchor_root_protocol/.test(fs.readFileSync(file, 'utf8'))
}

/**
 * The two hub trees, from the environment the stack driver prepares. An unset new root means
 * the hub the stack was built from. Trees that do not differ in the fix would let every
 * later assertion pass or fail for the wrong reason, so they end the drive here.
 */
function resolveTrees (env, buildRoot) {
    assert.ok(env.ROOT_ROLL_OLD_HUB_ROOT,
        'FAILED DRIVE (not a skip): ROOT_ROLL_OLD_HUB_ROOT names the tree holding the old release\'s xchain-hub')
    const oldRoot = hubTree('ROOT_ROLL_OLD_HUB_ROOT', env.ROOT_ROLL_OLD_HUB_ROOT)
    const newRoot = hubTree('ROOT_ROLL_NEW_HUB_ROOT', env.ROOT_ROLL_NEW_HUB_ROOT || buildRoot)
    assert.ok(!advertisesRootProtocol(oldRoot),
        'FAILED DRIVE (not a skip): the old hub tree ' + oldRoot + ' already carries the paged root protocol')
    assert.ok(advertisesRootProtocol(newRoot),
        'FAILED DRIVE (not a skip): the new hub tree ' + newRoot + ' lacks the paged root protocol; set ROOT_ROLL_NEW_REF')
    return { oldRoot, newRoot }
}

module.exports = {
    HUB_COUNT, PAYLOAD_LIMIT, PRICE_ROWS, ANNOUNCE_RETRY_MS, DOGE_CONFIRMATIONS,
    CHECKPOINT_INTERVAL_BLOCKS, GATES, HUB_ENV, hubSource, resolveTrees
}
