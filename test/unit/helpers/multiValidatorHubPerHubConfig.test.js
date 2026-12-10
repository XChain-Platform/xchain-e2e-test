/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/


const assert = require('assert')
const nodeTest = require('node:test')

const { MultiValidatorHub } = require('../../helpers/multiValidatorHubHelper.js')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it

function recordingFactory (configs) {
    return function build (dbHost, dbPort, dbName, dbUser, dbPass, p2pConfig) {
        configs.push(p2pConfig)
        const noop = async () => {}
        return { start: noop, startP2P: noop, startConsensus: noop, startAttestation: noop,
            registerValidator: noop, close: noop }
    }
}

describe('MultiValidatorHub per-hub p2pConfig', function () {
    it('merges each hub index its own keys after the shared extras', async function () {
        const configs = []
        const mvh = new MultiValidatorHub({
            count: 3, dbUser: 'u', dbPass: 'p', basePort: 42000,
            hubFactory: recordingFactory(configs),
            extraP2pConfig: { SHARED: 'x', HUB_DATA_DIR: 'shared' },
            perHubP2pConfig: index => ({ HUB_DATA_DIR: '/legs/hub-' + index }),
        })
        await mvh.start()
        try {
            assert.deepStrictEqual(configs.map(c => c.HUB_DATA_DIR),
                ['/legs/hub-0', '/legs/hub-1', '/legs/hub-2'])
            assert.ok(configs.every(c => c.SHARED === 'x'))
        } finally {
            await mvh.stop()
        }
    })

    it('leaves the config untouched when no per-hub hook is given', async function () {
        const configs = []
        const mvh = new MultiValidatorHub({
            count: 1, dbUser: 'u', dbPass: 'p', basePort: 42100, hubFactory: recordingFactory(configs),
        })
        await mvh.start()
        try {
            assert.strictEqual(configs[0].HUB_DATA_DIR, undefined)
        } finally {
            await mvh.stop()
        }
    })
})
