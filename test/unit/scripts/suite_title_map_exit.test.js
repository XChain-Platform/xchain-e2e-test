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
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const MAP = path.join(__dirname, '..', '..', '..', 'bin', 'suite-title-map.js')

// A stand-in for the Mocha binary: prints the given stdout and exits with the given status.
function stubMocha(dir, stdout, status) {
    const bin = path.join(dir, 'mocha-stub.js')
    fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)})\nprocess.exit(${status})\n`)
    fs.chmodSync(bin, 0o755)
    return bin
}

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

function runMap(dir, stdout, status, extra) {
    const out = path.join(dir, 'pin.json')
    const result = spawnSync(process.execPath, [MAP, '--script', 'test:unit', '--out', out].concat(extra || []), {
        env: Object.assign({}, process.env, { MOCHA_BIN: stubMocha(dir, stdout, status) }),
        encoding: 'utf8',
    })
    return { result, out }
}

describe('suite-title-map exit status', function () {
    let dir

    beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-title-map-'))
    })

    afterEach(function () {
        fs.rmSync(dir, { recursive: true, force: true })
    })

    it('exits 0 when every script is mapped and passes', function () {
        const { result } = runMap(dir, report([]), 0)
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
    })

    it('exits 3, not 1, when a script is mapped but its Mocha run failed, and still records its titles and error', function () {
        const { result, out } = runMap(dir, report(['example fails']), 1)
        assert.match(result.stdout, /test:unit +ERROR: Mocha exited 1 with 1 failure\(s\)/)
        assert.strictEqual(result.status, 3, result.stdout + result.stderr)
        const pin = JSON.parse(fs.readFileSync(out, 'utf8'))
        assert.strictEqual(pin.scripts['test:unit'].error, 'Mocha exited 1 with 1 failure(s)')
        assert.strictEqual(pin.scripts['test:unit'].titleCount, 2)
    })

    it('exits 1 when a script produced no map at all', function () {
        const { result } = runMap(dir, 'not json at all', 1)
        assert.match(result.stdout, /test:unit +ERROR: unparseable Mocha JSON/)
        assert.strictEqual(result.status, 1, result.stdout + result.stderr)
    })

    it('exits 1 when Mocha ran but collected no titles', function () {
        const { result } = runMap(dir, JSON.stringify({ stats: {}, tests: [], passes: [], pending: [], failures: [{}] }), 1)
        assert.strictEqual(result.status, 1, result.stdout + result.stderr)
    })
})
