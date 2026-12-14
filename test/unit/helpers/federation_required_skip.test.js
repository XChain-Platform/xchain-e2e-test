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

// A federation or anchor leg that finds no Docker, hub database or RPC endpoint
// must not skip when E2E_REQUIRE_FEDERATION is set: a skip exits 0 with every
// test pending, which reads as green while asserting nothing. These cases pin
// the rule at three levels:
//
//   1. skipOrRequire itself: throws under the flag, skips without it.
//   2. The real suites that can reach their prerequisite check with no venue,
//      run as child mocha processes with a docker that always fails: required
//      means a non-zero exit with the reason in the failure and nothing
//      pending, optional means exit 0 with the reason printed.
//   3. A source scan of test/federation: a raw mocha skip there is a way back
//      to the green-by-skipping shape, so every skip must go through the guard.

const assert = require('assert')
const childProcess = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { skipOrRequire } = require('../../helpers/federationGuards')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const MOCHA = path.join(ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js')
const FEDERATION_DIR = path.join(ROOT, 'test', 'federation')

function fakeCtx() {
    return { skipped: false, skip() { this.skipped = true } }
}

function withFlag(value, fn) {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'E2E_REQUIRE_FEDERATION')
    const prev = process.env.E2E_REQUIRE_FEDERATION
    if (value === undefined) delete process.env.E2E_REQUIRE_FEDERATION
    else process.env.E2E_REQUIRE_FEDERATION = value
    try { return fn() } finally {
        if (had) process.env.E2E_REQUIRE_FEDERATION = prev
        else delete process.env.E2E_REQUIRE_FEDERATION
    }
}

describe('federation prerequisites: a required leg cannot skip to green', function () {
    this.timeout(120000)

    describe('skipOrRequire', () => {
        it('throws with the reason when E2E_REQUIRE_FEDERATION=1, and does not skip', () => {
            const ctx = fakeCtx()
            withFlag('1', () => {
                assert.throws(() => skipOrRequire(ctx, 'no Docker available'),
                    /E2E_REQUIRE_FEDERATION is set but no Docker available/)
            })
            assert.strictEqual(ctx.skipped, false)
        })

        it('treats E2E_REQUIRE_FEDERATION=true the same as 1', () => {
            const ctx = fakeCtx()
            withFlag('true', () => {
                assert.throws(() => skipOrRequire(ctx, 'no database'), /no database/)
            })
            assert.strictEqual(ctx.skipped, false)
        })

        it('skips through the mocha context and returns false when the flag is unset', () => {
            const ctx = fakeCtx()
            const result = withFlag(undefined, () => skipOrRequire(ctx, 'no Docker available'))
            assert.strictEqual(result, false)
            assert.strictEqual(ctx.skipped, true)
        })

        it('does not treat 0 or an empty value as required', () => {
            for (const value of ['0', '']) {
                const ctx = fakeCtx()
                withFlag(value, () => skipOrRequire(ctx, 'no Docker available'))
                assert.strictEqual(ctx.skipped, true, 'flag value ' + JSON.stringify(value))
            }
        })
    })

    describe('suites that reach their prerequisite check without a venue', () => {
        // Each suite, with no Docker and no hub database in the environment, stops at
        // its first prerequisite. `tests` is how many cases go pending when it skips.
        const SUITES = [
            { file: 'anchor_acceptance.test.js', tests: 2 },
            { file: 'anchor_degraded_archive.test.js', tests: 3 },
            { file: 'anchor_fold/af5_follower_recompute.test.js', tests: 1 },
            { file: 'attestation_signer_wiring.test.js', tests: 2 },
            { file: 'multi_hub_node_proof.test.js', tests: 2 },
            // Database credentials present, so only the bitcoind RPC endpoint is missing.
            { file: 'multi_hub_node_proof.test.js', tests: 2, label: 'without an RPC endpoint', noRpc: true },
        ]

        let toolDir = null
        let reportDir = null

        before(() => {
            toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fed-skip-bin-'))
            reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fed-skip-out-'))
            // A docker that always fails: the suites see "no Docker" on any machine,
            // including one that has it.
            fs.writeFileSync(path.join(toolDir, 'docker'), '#!/bin/sh\nexit 97\n', { mode: 0o755 })
        })

        after(() => {
            fs.rmSync(toolDir, { recursive: true, force: true })
            fs.rmSync(reportDir, { recursive: true, force: true })
        })

        function run(suite, flag) {
            const file = suite.file
            const reportFile = path.join(reportDir,
                file.replace(/[^a-z0-9]/gi, '_') + (suite.noRpc ? '_rpc' : '') + '-' + String(flag) + '.json')
            // Credentials and the RPC URL are pinned empty: a suite that loads a repo-root
            // .env keeps keys already present in the environment, so a venue file cannot
            // supply the prerequisite this run withholds.
            const env = {
                PATH: toolDir + path.delimiter + path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin',
                HOME: reportDir,
                HUB_DB_USER: '',
                HUB_DB_PASS: '',
                FULLNODE_BTC_RPC_URL: '',
            }
            if (flag !== undefined) env.E2E_REQUIRE_FEDERATION = flag
            const args = [MOCHA, '--no-config', '--no-package', '--timeout', '60000', '--exit',
                '--reporter', 'json', '--reporter-option', 'output=' + reportFile]
            if (suite.noRpc) {
                env.HUB_DB_USER = 'fixture'
                env.HUB_DB_PASS = 'fixture'
            }
            args.push(path.join(FEDERATION_DIR, file))
            const child = childProcess.spawnSync(process.execPath, args, {
                cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 100000,
            })
            let report = null
            try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) } catch (internal) {}
            return { child, report, text: String(child.stdout || '') + String(child.stderr || '') }
        }

        for (const suite of SUITES) {
            const name = suite.file + (suite.label ? ' ' + suite.label : '')
            for (const flag of ['1', 'true']) {
                it(name + ' fails with the reason when E2E_REQUIRE_FEDERATION=' + flag, () => {
                    const { child, report, text } = run(suite, flag)
                    assert.ok(report && report.stats, 'mocha produced no JSON report:\n' + text)
                    assert.notStrictEqual(child.status, 0, 'a required leg with no prerequisites exited 0:\n' + text)
                    assert.ok(report.stats.failures >= 1, 'no failure reported:\n' + text)
                    assert.strictEqual(report.stats.pending, 0, 'a required leg left cases pending:\n' + text)
                    assert.strictEqual(report.stats.passes, 0)
                    const messages = report.failures.map((failure) => failure.err && failure.err.message).join('\n')
                    assert.match(messages, /E2E_REQUIRE_FEDERATION is set but/)
                })
            }

            it(name + ' still skips locally, with the reason printed, when the flag is unset', () => {
                const { child, report, text } = run(suite, undefined)
                assert.ok(report && report.stats, 'mocha produced no JSON report:\n' + text)
                assert.strictEqual(child.status, 0, 'the optional skip must stay green:\n' + text)
                assert.strictEqual(report.stats.failures, 0)
                assert.strictEqual(report.stats.passes, 0)
                assert.strictEqual(report.stats.pending, suite.tests)
                assert.match(text, /\[skip\] \S|SKIP: \S/, 'the skip printed no reason:\n' + text)
            })
        }
    })

    describe('test/federation source', () => {
        // The fold falsification drivers skip only because the driver they run skipped,
        // and the whole-suite gates choose between describe and describe.skip on the
        // flag itself. Neither turns a missing prerequisite into a pass on a required run.
        const ALLOWED = new Set([
            'anchor_fold/falsify_af3.test.js',
            'anchor_fold/falsify_af4.test.js',
            'anchor_fold/falsify_af5.test.js',
        ])
        const RAW_SKIP = /\b(?:this|ctx|context|self|mocha|mochaContext|suite)\.skip\s*\(/

        function walk(dir, found) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) walk(full, found)
                else if (entry.name.endsWith('.js')) found.push(full)
            }
            return found
        }

        it('has no raw mocha skip outside the guard', () => {
            const offenders = []
            for (const file of walk(FEDERATION_DIR, [])) {
                const rel = path.relative(FEDERATION_DIR, file).split(path.sep).join('/')
                if (ALLOWED.has(rel)) continue
                fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
                    if (RAW_SKIP.test(line)) offenders.push(rel + ':' + (index + 1) + ': ' + line.trim())
                })
            }
            assert.deepStrictEqual(offenders, [],
                'a federation suite skips without consulting E2E_REQUIRE_FEDERATION; use skipOrRequire:\n' +
                offenders.join('\n'))
        })
    })
})
