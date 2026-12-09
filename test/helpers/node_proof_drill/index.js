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
 * Drill helpers for the full-node tier (NODEPROOF) federation test: per-leg
 * spend-log isolation, bounded verdict mining and hub log capture.
 *
 ********************************************************************/

'use strict'

const fs = require('fs')
const path = require('path')
const util = require('util')

// Blocks of the accept window left unmined so the verdict lands with margin.
const WINDOW_MARGIN_BLOCKS = 4

const ALREADY_SPENT = /(\d+) epoch\(s\) already spent per the spend log/g

// A fresh directory per leg, so no leg inherits another leg's spend log or
// spend-state (the hub refuses a repeat epoch on a reset chain as already spent).
function createLegPaths ({ hubCount, root } = {}) {
    const base = root || path.join(__dirname, '..', '..', '..', 'tmp', 'nodeproof-legs')
    fs.mkdirSync(base, { recursive: true })
    const legDir = fs.mkdtempSync(path.join(base, 'leg-'))
    const logDir = process.env.ATTEST_VENUE_LOG_DIR || process.env.BRIDGE_RAIL_JOURNAL_DIR ||
        path.join(legDir, 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    const hubs = []
    for (let i = 0; i < hubCount; i++) {
        const dataDir = path.join(legDir, 'hub-' + i, 'data')
        fs.mkdirSync(path.join(dataDir, 'spend-state'), { recursive: true })
        hubs.push({
            dataDir,
            spendLogPath: path.join(dataDir, 'fullnode-verdict.spend.jsonl'),
            spendStatePath: path.join(dataDir, 'spend-state', 'FullNodeChallengeRound.json'),
        })
    }
    return { legDir, logDir, hubs }
}

// The p2pConfig keys that point one hub at its own spend log and spend-state.
function hubSpendConfig (paths, index) {
    const hub = paths.hubs[index]
    return {
        HUB_DATA_DIR: hub.dataDir,
        FULLNODE_SPEND_LOG_PATH: hub.spendLogPath,
        FULLNODE_SPEND_STATE_PATH: hub.spendStatePath,
    }
}

// Every "N epoch(s) already spent" count found in captured hub output.
function alreadySpentCounts (text) {
    return Array.from(String(text).matchAll(ALREADY_SPENT), m => Number(m[1]))
}

// Pass bar: each hub started with no epoch already spent, in its output and in
// the state the engine recovered from its spend log.
function assertNoEpochsPreSpent (text, engines) {
    const counts = alreadySpentCounts(text)
    const bad = counts.filter(n => n !== 0)
    if (bad.length) throw new Error('hub started with epochs already spent: ' + bad.join(','))
    engines.forEach((engine, i) => {
        const n = engine && engine['_committedEpochs'] ? engine['_committedEpochs'].size : 0
        if (n !== 0) throw new Error('hub ' + i + ' recovered ' + n + ' spent epoch(s) at startup')
    })
}

// How many blocks to mine after a challenge: the accept window less a margin.
function verdictMineBudget (acceptWindow) {
    const window = Number(acceptWindow)
    if (!Number.isFinite(window) || window <= 0) throw new Error('bad accept window: ' + acceptWindow)
    return Math.max(1, window - WINDOW_MARGIN_BLOCKS)
}

// The accept window as the hubs resolved it, falling back to the harness config.
function resolveAcceptWindow (engines, fallback) {
    for (const engine of engines) {
        const n = engine && Number(engine.acceptWindow)
        if (Number.isFinite(n) && n > 0) return n
    }
    return Number(fallback)
}

// Highest epoch any engine has opened a round for, or null.
function newestRoundEpoch (engines) {
    let best = null
    for (const engine of engines) {
        if (!engine || !engine.rounds) continue
        for (const epoch of engine.rounds.keys()) if (best === null || epoch > best) best = epoch
    }
    return best
}

// Poll without mining until check() returns a value other than null/false.
async function waitWithoutMining (check, { timeoutMs, pollMs, sleep, now }) {
    const wait = sleep || (ms => new Promise(r => setTimeout(r, ms)))
    const clock = now || Date.now
    const deadline = clock() + timeoutMs
    while (clock() < deadline) {
        const found = await check()
        if (found !== null && found !== false && found !== undefined) return found
        await wait(pollMs)
    }
    return null
}

// Mine one block at a time, up to budget, stopping once the verdict has landed.
// Returns { mined, landed }.
async function mineUntilVerdict ({ budget, mineOne, verdictLanded, settle }) {
    let mined = 0
    while (mined < budget) {
        if (await verdictLanded()) return { mined, landed: true }
        await mineOne()
        mined++
        if (settle) await settle()
    }
    return { mined, landed: await verdictLanded() }
}

// Tee console output into one file for the leg; stop() restores the console.
function teeConsole (file) {
    const fd = fs.openSync(file, 'a')
    const methods = ['log', 'info', 'warn', 'error']
    const original = {}
    for (const name of methods) {
        original[name] = console[name]
        console[name] = (...args) => {
            try { fs.writeSync(fd, util.format(...args) + '\n') } catch (_) { /* tee is best effort */ }
            return original[name].apply(console, args)
        }
    }
    return {
        stop () {
            for (const name of methods) console[name] = original[name]
            fs.closeSync(fd)
        },
    }
}

function copyIfPresent (from, to) {
    if (!fs.existsSync(from)) return false
    fs.copyFileSync(from, to)
    return true
}

// At leg close: one directory per hub holding its spend log, spend-state and a
// summary of the rounds its engine ran.
function captureHubArtifacts (engines, paths) {
    engines.forEach((engine, i) => {
        const out = path.join(paths.logDir, 'hub-' + i)
        fs.mkdirSync(out, { recursive: true })
        copyIfPresent(paths.hubs[i].spendLogPath, path.join(out, 'fullnode-verdict.spend.jsonl'))
        copyIfPresent(paths.hubs[i].spendStatePath, path.join(out, 'FullNodeChallengeRound.json'))
        const rounds = engine && engine.rounds ? Array.from(engine.rounds, ([epoch, st]) => ({
            epoch, closed: !!st.closed, finalized: !!st.finalized, leadRank: st.leadRank,
        })) : []
        const summary = { rounds, committedEpochs: engine && engine['_committedEpochs']
            ? Array.from(engine['_committedEpochs']) : [] }
        fs.writeFileSync(path.join(out, 'engine-summary.json'), JSON.stringify(summary, null, 2) + '\n')
    })
}

module.exports = {
    WINDOW_MARGIN_BLOCKS,
    alreadySpentCounts,
    assertNoEpochsPreSpent,
    captureHubArtifacts,
    createLegPaths,
    hubSpendConfig,
    mineUntilVerdict,
    newestRoundEpoch,
    resolveAcceptWindow,
    teeConsole,
    verdictMineBudget,
    waitWithoutMining,
}
