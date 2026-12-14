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

const { spawnSync } = require('child_process')

// The default stack driver shells out to `<docker> compose ...`, so the drill can only
// run where that docker answers. The probe asks the daemon for its version, the same
// question the disposable-database helper asks.
const PROBE_ARGS = Object.freeze(['version', '--format', '{{.Server.Version}}'])
const DEFAULT_PROBE_TIMEOUT_MS = 15000

function setting (env, name, fallback) {
    return env[name] === undefined || env[name] === '' ? fallback : env[name]
}

function describeProbe (docker) {
    return '"' + [docker, ...PROBE_ARGS].join(' ') + '"'
}

// Run the probe once and say why docker is unusable, or null when it answers.
function probeDocker (env, dependencies) {
    const docker = setting(env, 'XCHAIN_HUB_FAILOVER_DOCKER', 'docker')
    const run = (dependencies && dependencies.spawnSync) || spawnSync
    const timeout = Number(setting(env, 'XCHAIN_HUB_FAILOVER_DOCKER_PROBE_TIMEOUT_MS',
        DEFAULT_PROBE_TIMEOUT_MS)) || DEFAULT_PROBE_TIMEOUT_MS
    const result = run(docker, PROBE_ARGS, { stdio: 'ignore', timeout, env })
    if (result.status === 0) return null
    const probe = describeProbe(docker)
    if (result.error && result.error.code === 'ETIMEDOUT')
        return 'probe ' + probe + ' timed out after ' + timeout + ' ms'
    if (result.error)
        return 'probe ' + probe + ' did not run (' + (result.error.code || result.error.message) + ')'
    if (result.signal) return 'probe ' + probe + ' was killed by ' + result.signal
    return 'probe ' + probe + ' exited ' + result.status
}

// A custom driver adapter does not use docker, and XCHAIN_REQUIRE_SIBLINGS=1 is the tree's
// switch that turns an unavailable-venue skip into a failure. Both mean the drill must run
// and fail loudly rather than skip.
function hubFailoverVenue (env, dependencies) {
    if (setting(env, 'XCHAIN_HUB_FAILOVER_DRIVER', '')) return { up: true }
    if (env.XCHAIN_REQUIRE_SIBLINGS === '1') return { up: true }
    const failure = probeDocker(env, dependencies)
    return failure === null
        ? { up: true }
        : { up: false, unavailable: 'docker is not usable for the hub-failover drill: ' + failure }
}

// Skip the running test, printing the reason, only when docker does not answer the probe.
function skipWithoutDocker (mocha, env, dependencies) {
    const venue = hubFailoverVenue(env, dependencies)
    const up = venue.up
    if (!up) {
        console.log('SKIPPED: ' + venue.unavailable)
        mocha.skip()
    }
}

module.exports = { PROBE_ARGS, probeDocker, hubFailoverVenue, skipWithoutDocker }
