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

'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const nodeTest = require('node:test')

const drill = require('../../helpers/node_proof_drill')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it
const NODEPROOF_SUITE = path.resolve(__dirname, '..', '..', 'federation', 'multi_hub_node_proof.test.js')

function scratch () {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'np-drill-unit-'))
}

describe('NODEPROOF drill leg paths', function () {
    it('gives every hub and every leg its own spend log and spend-state', function () {
        const root = scratch()
        const a = drill.createLegPaths({ hubCount: 3, root })
        const b = drill.createLegPaths({ hubCount: 3, root })
        const all = [...a.hubs, ...b.hubs].flatMap(h => [h.spendLogPath, h.spendStatePath])
        assert.strictEqual(new Set(all).size, 12)
        assert.notStrictEqual(a.legDir, b.legDir)
        assert.ok(fs.existsSync(path.dirname(a.hubs[2].spendStatePath)))
    })

    it('hands each hub index its private paths as p2pConfig keys', function () {
        const paths = drill.createLegPaths({ hubCount: 2, root: scratch() })
        const c0 = drill.hubSpendConfig(paths, 0)
        const c1 = drill.hubSpendConfig(paths, 1)
        assert.strictEqual(c0.FULLNODE_SPEND_LOG_PATH, paths.hubs[0].spendLogPath)
        assert.notStrictEqual(c0.FULLNODE_SPEND_LOG_PATH, c1.FULLNODE_SPEND_LOG_PATH)
        assert.notStrictEqual(c0.HUB_DATA_DIR, c1.HUB_DATA_DIR)
    })
})

describe('NODEPROOF drill startup pass bar', function () {
    it('reads every already-spent count out of hub output', function () {
        const text = 'x (0 epoch(s) already spent per the spend log)\ny (1 epoch(s) already spent per the spend log)'
        assert.deepStrictEqual(drill.alreadySpentCounts(text), [0, 1])
    })

    it('refuses a hub that started with a spent epoch', function () {
        assert.throws(() => drill.assertNoEpochsPreSpent('1 epoch(s) already spent per the spend log', []),
            /already spent/)
        assert.throws(() => drill.assertNoEpochsPreSpent('', [{ _committedEpochs: new Set([144]) }]),
            /recovered 1 spent epoch/)
    })

    it('passes when every hub starts clean', function () {
        assert.doesNotThrow(() => drill.assertNoEpochsPreSpent(
            '0 epoch(s) already spent per the spend log', [{ _committedEpochs: new Set() }, null]))
    })
})

describe('NODEPROOF drill verdict mining', function () {
    it('keeps a four block margin inside the accept window the hub reports', function () {
        assert.strictEqual(drill.verdictMineBudget(24), 20)
        assert.strictEqual(drill.verdictMineBudget(20), 16)
        assert.strictEqual(drill.verdictMineBudget(3), 1)
        assert.throws(() => drill.verdictMineBudget(0), /bad accept window/)
        assert.strictEqual(drill.resolveAcceptWindow([null, { acceptWindow: 24 }], 20), 24)
        assert.strictEqual(drill.resolveAcceptWindow([null], 20), 20)
    })

    it('stops mining once the verdict lands', async function () {
        let mined = 0
        const result = await drill.mineUntilVerdict({
            budget: 20, mineOne: async () => { mined++ }, verdictLanded: async () => mined >= 5,
        })
        assert.deepStrictEqual(result, { mined: 5, landed: true })
    })

    it('never mines past the budget when no verdict lands', async function () {
        let mined = 0
        const result = await drill.mineUntilVerdict({
            budget: 16, mineOne: async () => { mined++ }, verdictLanded: async () => false,
        })
        assert.deepStrictEqual(result, { mined: 16, landed: false })
    })

    it('waits without mining and times out on a clock it is given', async function () {
        let t = 0
        let polls = 0
        const found = await drill.waitWithoutMining(async () => { polls++; return null },
            { timeoutMs: 100, pollMs: 40, now: () => t, sleep: async ms => { t += ms } })
        assert.strictEqual(found, null)
        assert.strictEqual(polls, 3)
        assert.strictEqual(await drill.waitWithoutMining(async () => 288, { timeoutMs: 10, pollMs: 1 }), 288)
    })

    it('finds the newest challenge epoch across engines', function () {
        const engines = [{ rounds: new Map([[144, {}]]) }, null, { rounds: new Map([[288, {}], [144, {}]]) }]
        assert.strictEqual(drill.newestRoundEpoch(engines), 288)
        assert.strictEqual(drill.newestRoundEpoch([null]), null)
    })
})

describe('NODEPROOF drill log capture', function () {
    it('writes each hub its own spend artifacts and round summary', function () {
        const paths = drill.createLegPaths({ hubCount: 2, root: scratch() })
        fs.writeFileSync(paths.hubs[0].spendLogPath, '{"epoch":144}\n')
        const engines = [{ rounds: new Map([[144, { finalized: true, closed: true, leadRank: 0 }]]),
            _committedEpochs: new Set([144]) }, null]
        drill.captureHubArtifacts(engines, paths)
        const out0 = path.join(paths.logDir, 'hub-0')
        assert.strictEqual(fs.readFileSync(path.join(out0, 'fullnode-verdict.spend.jsonl'), 'utf8'), '{"epoch":144}\n')
        const summary = JSON.parse(fs.readFileSync(path.join(out0, 'engine-summary.json'), 'utf8'))
        assert.deepStrictEqual(summary.committedEpochs, [144])
        assert.ok(fs.existsSync(path.join(paths.logDir, 'hub-1', 'engine-summary.json')))
    })

    it('tees console output into the leg log and restores the console', function () {
        const file = path.join(scratch(), 'hubs.log')
        const original = console.log
        console.log = () => {}
        const silent = console.log
        const tee = drill.teeConsole(file)
        console.log('captured line')
        tee.stop()
        assert.strictEqual(console.log, silent)
        console.log = original
        assert.match(fs.readFileSync(file, 'utf8'), /captured line/)
    })
})

describe('NODEPROOF suite wiring', function () {
    const source = fs.readFileSync(NODEPROOF_SUITE, 'utf8')

    it('gives every hub private spend paths and captures logs at close', function () {
        assert.match(source, /perHubP2pConfig:\s*index => drill\.hubSpendConfig\(legPaths, index\)/)
        assert.match(source, /drill\.assertNoEpochsPreSpent\(/)
        assert.match(source, /drill\.captureHubArtifacts\(/)
    })

    it('mines the verdict one block at a time inside the accept window', function () {
        assert.match(source, /drill\.waitWithoutMining\(/)
        assert.match(source, /drill\.mineUntilVerdict\(/)
        assert.match(source, /drill\.verdictMineBudget\(/)
    })
})
