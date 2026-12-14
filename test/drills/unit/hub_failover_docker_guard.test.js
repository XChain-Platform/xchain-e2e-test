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
const path = require('path')
const { spawnSync } = require('child_process')
const {
    PROBE_ARGS, probeDocker, hubFailoverVenue, skipWithoutDocker,
} = require('../lib/hubFailoverDockerGuard')
const checker = require('../../../bin/check-mirror-pendings')

const STUB_OK = path.resolve(__dirname, 'fixtures/docker_stub_ok.sh')
const STUB_FAIL = path.resolve(__dirname, 'fixtures/docker_stub_fail.sh')
const DRILL = path.resolve(__dirname, '../hub_failover.test.js')
const MOCHA = require.resolve('mocha/bin/mocha.js')

function fakeContext () {
    const context = { skips: 0, skip () { context.skips += 1 } }
    return context
}

function quiet (fn) {
    const original = console.log
    const lines = []
    console.log = (line) => { lines.push(String(line)) }
    try { fn(lines) } finally { console.log = original }
    return lines
}

function runDrill (env) {
    const clean = Object.assign({}, process.env)
    delete clean.XCHAIN_REQUIRE_SIBLINGS
    delete clean.XCHAIN_HUB_FAILOVER_DRIVER
    delete clean.XCHAIN_HUB_FAILOVER_DRIVER_ARGS
    const result = spawnSync(process.execPath,
        [MOCHA, '--no-config', '--reporter', 'json', '--timeout', '0', '--exit', DRILL], {
            env: Object.assign(clean, { XCHAIN_HUB_FAILOVER_DRIVER_TIMEOUT_MS: '3000' }, env),
            encoding: 'utf8',
            timeout: 60000,
        })
    const start = result.stdout.indexOf('{\n')
    const report = JSON.parse(result.stdout.slice(start, result.stdout.lastIndexOf('}') + 1))
    return { stats: report.stats, failures: report.failures, stdout: result.stdout }
}

describe('hub-failover drill docker guard', function () {
    it('does not skip when the docker probe exits 0', function () {
        const context = fakeContext()
        const lines = quiet(() => skipWithoutDocker(context, { XCHAIN_HUB_FAILOVER_DOCKER: STUB_OK }))
        assert.strictEqual(context.skips, 0)
        assert.deepStrictEqual(lines, [])
        assert.deepStrictEqual(hubFailoverVenue({ XCHAIN_HUB_FAILOVER_DOCKER: STUB_OK }), { up: true })
    })

    it('skips and names the probe and its exit code when docker exits non-zero', function () {
        const context = fakeContext()
        const lines = quiet(() => skipWithoutDocker(context, { XCHAIN_HUB_FAILOVER_DOCKER: STUB_FAIL }))
        assert.strictEqual(context.skips, 1)
        assert.strictEqual(lines.length, 1)
        assert.match(lines[0], /^SKIPPED: docker is not usable for the hub-failover drill: /)
        assert.ok(lines[0].includes('docker_stub_fail.sh version --format {{.Server.Version}}'), lines[0])
        assert.match(lines[0], /exited 97$/)
    })

    it('skips and names the spawn error when the docker executable is missing', function () {
        const context = fakeContext()
        const missing = path.resolve(__dirname, 'fixtures/no_such_docker')
        const lines = quiet(() => skipWithoutDocker(context, { XCHAIN_HUB_FAILOVER_DOCKER: missing }))
        assert.strictEqual(context.skips, 1)
        assert.match(lines[0], /did not run \(ENOENT\)/)
    })

    it('probes the docker the driver will call, with the version question', function () {
        const calls = []
        const spy = (command, args, options) => { calls.push({ command, args, options }); return { status: 0 } }
        assert.strictEqual(probeDocker({}, { spawnSync: spy }), null)
        assert.strictEqual(probeDocker({ XCHAIN_HUB_FAILOVER_DOCKER: '' }, { spawnSync: spy }), null)
        assert.strictEqual(probeDocker({ XCHAIN_HUB_FAILOVER_DOCKER: '/opt/docker' }, { spawnSync: spy }), null)
        assert.deepStrictEqual(calls.map((call) => call.command), ['docker', 'docker', '/opt/docker'])
        for (const call of calls) {
            assert.deepStrictEqual(call.args, PROBE_ARGS)
            assert.ok(call.options.timeout > 0 && call.options.timeout <= 60000)
        }
    })

    it('reports a probe timeout and a signal kill as unusable', function () {
        const timedOut = { status: null, error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
        assert.match(probeDocker({}, { spawnSync: () => timedOut }), /timed out after 15000 ms$/)
        assert.match(probeDocker({}, { spawnSync: () => ({ status: null, signal: 'SIGKILL' }) }), /killed by SIGKILL$/)
    })

    it('never skips, and never probes, when a custom driver is configured', function () {
        const context = fakeContext()
        let probes = 0
        const spy = () => { probes += 1; return { status: 97 } }
        quiet(() => skipWithoutDocker(context, { XCHAIN_HUB_FAILOVER_DRIVER: '/opt/adapter' }, { spawnSync: spy }))
        assert.strictEqual(context.skips, 0)
        assert.strictEqual(probes, 0)
    })

    it('never skips under XCHAIN_REQUIRE_SIBLINGS=1, so the drill fails loudly', function () {
        const context = fakeContext()
        quiet(() => skipWithoutDocker(context,
            { XCHAIN_REQUIRE_SIBLINGS: '1', XCHAIN_HUB_FAILOVER_DOCKER: STUB_FAIL }))
        assert.strictEqual(context.skips, 0)
        quiet(() => skipWithoutDocker(context,
            { XCHAIN_REQUIRE_SIBLINGS: '0', XCHAIN_HUB_FAILOVER_DOCKER: STUB_FAIL }))
        assert.strictEqual(context.skips, 1)
    })

    it('keeps the skip out of the pending claims the mirror checker counts', function () {
        for (const file of [DRILL, path.resolve(__dirname, '../lib/hubFailoverDockerGuard.js')]) {
            const source = fs.readFileSync(file, 'utf8')
            assert.deepStrictEqual(checker.parseSource(source, path.basename(file)).pending, [], file)
        }
    })

    it('reports the drill pending, not failing, under a non-working docker', function () {
        const run = runDrill({ XCHAIN_HUB_FAILOVER_DOCKER: STUB_FAIL })
        assert.strictEqual(run.stats.pending, 1, run.stdout)
        assert.strictEqual(run.stats.failures, 0, run.stdout)
        assert.strictEqual(run.stats.passes, 0)
    })

    it('still runs the drill, and fails it on a real driver failure, under a working docker', function () {
        const run = runDrill({ XCHAIN_HUB_FAILOVER_DOCKER: STUB_OK })
        assert.strictEqual(run.stats.pending, 0, run.stdout)
        assert.strictEqual(run.stats.failures, 1, run.stdout)
        assert.match(run.failures[0].err.message, /hub-failover driver/)
    })
})
