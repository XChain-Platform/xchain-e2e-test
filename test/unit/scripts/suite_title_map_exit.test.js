// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const crypto = require('crypto')
const path = require('path')
const { spawnSync } = require('child_process')

const MAP = path.join(__dirname, '..', '..', '..', 'bin', 'suite-title-map.js')
const MOCHA_STUB = path.join(__dirname, 'fixtures', 'suite-title-map-mocha-stub.js')
const FAILURE_PIN = path.join(__dirname, 'fixtures', 'suite-title-map-failure-pin.json')

function report(failures) {
    const file = path.join(__dirname, 'example.test.js')
    const tests = [{ file, fullTitle: 'example passes' }].concat(failures.map((title) => ({ file, fullTitle: title })))
    return JSON.stringify({
        stats: { tests: tests.length },
        tests,
        passes: [{}],
        pending: [],
        failures: failures.map((title) => ({ fullTitle: title })),
    }, null, 2)
}

function reportWithFailure(titles, failingTitle) {
    const file = path.join(__dirname, 'example.test.js')
    return JSON.stringify({
        stats: { tests: titles.length },
        tests: titles.map((fullTitle) => ({ file, fullTitle })),
        passes: titles.filter((title) => title !== failingTitle).map((fullTitle) => ({ file, fullTitle })),
        pending: [],
        failures: [{ file, fullTitle: failingTitle }],
    }, null, 2)
}

function digest(title) {
    return crypto.createHash('sha256').update(title).digest('hex')
}

function runMap(stdout, status, extra) {
    return spawnSync(process.execPath, [MAP, '--script', 'test:unit'].concat(extra || []), {
        env: Object.assign({}, process.env, {
            MOCHA_BIN: MOCHA_STUB,
            SUITE_MAP_STUB_STDOUT: stdout,
            SUITE_MAP_STUB_STATUS: String(status),
        }),
        encoding: 'utf8',
    })
}

describe('suite-title-map exit status', function () {
    it('exits 0 when every script is mapped and passes', function () {
        const result = runMap(report([]), 0)
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
    })

    it('exits 3, not 1, when a script is mapped but its Mocha run failed, and still records its titles and error', function () {
        const result = runMap(report(['example fails']), 1)
        assert.match(result.stdout, /test:unit +ERROR: Mocha exited 1 with 1 failure\(s\)/)
        assert.strictEqual(result.status, 3, result.stdout + result.stderr)
        const pin = JSON.parse(runMap(report(['example fails']), 1, ['--json']).stdout)
        assert.strictEqual(pin.scripts['test:unit'].error, 'Mocha exited 1 with 1 failure(s)')
        assert.strictEqual(pin.scripts['test:unit'].titleCount, 2)
    })

    it('exits 1 when a script produced no map at all', function () {
        const result = runMap('not json at all', 1)
        assert.match(result.stdout, /test:unit +ERROR: unparseable Mocha JSON/)
        assert.strictEqual(result.status, 1, result.stdout + result.stderr)
    })

    it('exits 1 when Mocha ran but collected no titles', function () {
        const result = runMap(JSON.stringify({ stats: {}, tests: [], passes: [], pending: [], failures: [{}] }), 1)
        assert.strictEqual(result.status, 1, result.stdout + result.stderr)
    })

    it('records failing titles separately without removing them from the pinned title set', function () {
        const failingTitle = 'example alpha fails'
        const stdout = reportWithFailure(['example passes', failingTitle], failingTitle)
        const pin = JSON.parse(runMap(stdout, 1, ['--json']).stdout)
        const entry = pin.scripts['test:unit']
        assert.deepStrictEqual(entry.failingTitles, [digest(failingTitle)])
        assert.ok(pin.titleSets[entry.files['test/unit/scripts/example.test.js']].includes(digest(failingTitle)))
    })

    it('compares the exact failing-title set when all collected titles stay the same', function () {
        const titles = ['example passes', 'example alpha fails', 'example beta fails']
        const same = runMap(reportWithFailure(titles, titles[1]), 1, ['--compare', FAILURE_PIN])
        assert.strictEqual(same.status, 0, same.stdout + same.stderr)

        const changed = runMap(reportWithFailure(titles, titles[2]), 1, ['--compare', FAILURE_PIN])
        assert.strictEqual(changed.status, 1, changed.stdout + changed.stderr)
        assert.match(changed.stdout, /failing_title_dropped/)
        assert.match(changed.stdout, /failing_title_added/)
    })
})
