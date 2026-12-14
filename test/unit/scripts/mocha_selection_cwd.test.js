'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A suite that resolves a mocha selection in-process must not end the run when
// the selection is empty or the run starts outside the repo root: mocha's own
// collector calls process.exit(1) on no match, which aborts the parent run with
// no summary. These guards run the real suite from a foreign cwd and pin that an
// empty selection throws instead of exiting.

const assert = require('assert')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { resolveSelection } = require('./support/mocha_selection')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const MOCHA = path.join(REPO_ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js')
const STUBBED_LANE_SUITE = path.join(REPO_ROOT, 'test', 'unit', 'scripts', 'stubbed_lane_hermetic.test.js')

describe('in-suite mocha selection', () => {

    it('finishes the whole run with a summary when started outside the repo root', function () {
        this.timeout(60000)
        const child = spawnSync(process.execPath,
            [MOCHA, '--no-config', '--no-package', '--timeout', '30000', '--exit', STUBBED_LANE_SUITE], {
                cwd: os.tmpdir(),
                encoding: 'utf8',
                maxBuffer: 16 * 1024 * 1024
            })
        const output = child.stdout + child.stderr
        assert.ok(!/No test files found/.test(output), output)
        assert.match(output, /\d+ passing/, output)
        assert.strictEqual(child.status, 0, output)
    })

    it('throws on an empty selection instead of exiting the process', () => {
        const realExit = process.exit
        let exited = false
        process.exit = () => { exited = true; throw new Error('process.exit called') }
        try {
            assert.throws(() => resolveSelection(['test/unit/scripts/no_such_dir_x/**/*.test.js']),
                /no test files matched .*no_such_dir_x/)
        } finally {
            process.exit = realExit
        }
        assert.strictEqual(exited, false, 'an empty selection must not exit the process')
    })

    it('resolves repo-relative globs the same way from any cwd', () => {
        const here = resolveSelection(['test/unit/scripts/mocha_selection_cwd.test.js'])
        assert.deepStrictEqual(here, ['test/unit/scripts/mocha_selection_cwd.test.js'])
        const previous = process.cwd()
        process.chdir(os.tmpdir())
        try {
            assert.deepStrictEqual(resolveSelection(['test/unit/scripts/mocha_selection_cwd.test.js']), here)
        } finally {
            process.chdir(previous)
        }
    })
})
