'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

function isoTime (value) {
    return (value instanceof Date ? value : new Date(value)).toISOString()
}

function compactUtcStamp (value) {
    return isoTime(value).replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function runnerStem (runner) {
    return path.basename(runner, path.extname(runner)).replace(/[^A-Za-z0-9_.-]+/g, '-')
}

function coinName (coin) {
    if (coin === undefined || coin === null || coin === '') return null
    const names = { bitcoin: 'BTC', btc: 'BTC', litecoin: 'LTC', ltc: 'LTC', dogecoin: 'DOGE', doge: 'DOGE' }
    return names[String(coin).toLowerCase()] || String(coin).toUpperCase()
}

function gitHead (repoDir) {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
}

function collectCommits (options) {
    const readHead = options.gitHead || gitHead
    const exists = options.existsSync || fs.existsSync
    const commits = {
        [options.repoName || 'xchain-e2e-test']: readHead(options.repoRoot),
    }
    const siblingRoot = options.siblingRoot || path.dirname(options.repoRoot)
    for (const repo of options.siblingRepos || []) {
        const repoDir = path.join(siblingRoot, repo)
        if (!exists(repoDir)) continue
        try {
            commits[repo] = readHead(repoDir)
        } catch {
            // A present path that is not a checkout did not supply code to this run.
        }
    }
    return commits
}

function armedMapFingerprint (armedMap) {
    if (armedMap === undefined || armedMap === null) return null
    const bytes = Buffer.isBuffer(armedMap)
        ? armedMap
        : Buffer.from(typeof armedMap === 'string' ? armedMap : JSON.stringify(armedMap))
    return crypto.createHash('sha256').update(bytes).digest('hex')
}

function relativeReportFile (file, repoRoot) {
    if (!file) return null
    const rel = path.isAbsolute(file) ? path.relative(repoRoot, file) : file
    return rel.split(path.sep).join('/')
}

function mochaFiles (report, options = {}) {
    const repoRoot = options.repoRoot || process.cwd()
    const mapFile = options.mapFile || (file => file)
    const files = new Map()
    const ensure = (file) => {
        if (!file) return null
        if (!files.has(file)) files.set(file, { file, passed: 0, failed: 0, pending: 0, titles: [] })
        return files.get(file)
    }
    for (const expected of options.expectedFiles || []) ensure(mapFile(expected))
    const add = (entry, state) => {
        const item = ensure(mapFile(relativeReportFile(entry && entry.file, repoRoot)))
        if (!item) return
        item[state]++
        item.titles.push({
            title: String(entry.fullTitle || entry.title || ''),
            state: state === 'passed' ? 'passed' : (state === 'failed' ? 'failed' : 'pending'),
        })
    }
    for (const entry of report.passes || []) add(entry, 'passed')
    for (const entry of report.failures || []) add(entry, 'failed')
    for (const entry of report.pending || []) add(entry, 'pending')
    return [...files.values()]
}

function buildRailRunRecord (options) {
    const finishedAt = options.finishedAt || new Date()
    return {
        schema: 1,
        kind: 'rail-run',
        startedAt: isoTime(options.startedAt),
        finishedAt: isoTime(finishedAt),
        runner: options.runner,
        venue: options.venue,
        coin: coinName(options.coin),
        commits: collectCommits(options),
        armedMapFingerprint: options.armedMapFingerprint === undefined
            ? armedMapFingerprint(options.armedMap)
            : options.armedMapFingerprint,
        files: options.files || [],
    }
}

function writeRailRunRecord (options) {
    const env = options.env || process.env
    if (env.RAIL_RUN_RECORD === '0') return null
    const io = options.io || fs
    const warn = options.warn || console.warn
    try {
        const record = buildRailRunRecord(options)
        const outputDir = options.outputDir || path.join(options.repoRoot, 'tmp', 'verdicts')
        io.mkdirSync(outputDir, { recursive: true })
        const outputPath = path.join(outputDir,
            runnerStem(options.runner) + '-' + compactUtcStamp(record.finishedAt) + '.json')
        io.writeFileSync(outputPath, JSON.stringify(record, null, 2) + '\n')
        return outputPath
    } catch (error) {
        warn('warning: could not write rail run record: ' + error.message)
        return null
    }
}

module.exports = {
    armedMapFingerprint,
    buildRailRunRecord,
    coinName,
    collectCommits,
    compactUtcStamp,
    mochaFiles,
    writeRailRunRecord,
}
