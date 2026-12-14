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

// The seated DOGE federation hub runs with the capability file a validator install writes:
// HUB_CAPABILITY_CONFIG points at a read-only mount, and the file lists every canonical BTC
// staking capability with the MIN_STAKE floor from the hub's own coins registry.

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const nodeTest = require('node:test')
const yaml = require('js-yaml')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it

const ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const DRIVER = path.join(ROOT, 'bin', 'attest-mirror-stack-driver.sh')
const HUB = path.resolve(ROOT, '..', 'xchain-hub')
const DOGE_LEG = 'test/federation/anchor_acceptance.test.js'
const PROJECT = 'xca71'

function writeExecutable (file, lines) {
    fs.writeFileSync(file, lines.join('\n') + '\n')
    fs.chmodSync(file, 0o755)
}

// A stack root whose setup step only makes the project directory, and a docker that logs and
// lists nothing, so the driver's up phase reaches the DOGE hub override without a daemon.
function fixture () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attest-mirror-doge-caps-'))
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    writeExecutable(path.join(root, 'setup-stack.sh'), [
        '#!/bin/sh',
        'mkdir -p "$ATTEST_MIRROR_STACK_ROOT/' + PROJECT + '"',
    ])
    writeExecutable(path.join(bin, 'docker'), [
        '#!/bin/sh',
        'printf "docker %s\\n" "$*" >> "$FAKE_DRIVER_LOG"',
    ])
    return { root, bin, log: path.join(root, 'run.log') }
}

function runUp (f) {
    return spawnSync(DRIVER, ['up', '--stack', 'doge-caps-1', '--slot', '0', '--leg', DOGE_LEG], {
        cwd: ROOT,
        env: Object.assign({}, process.env, {
            ATTEST_MIRROR_STACK_ROOT: f.root,
            ATTEST_MIRROR_STACK_PREFIX: 'xca7',
            FAKE_DRIVER_LOG: f.log,
            PATH: f.bin + path.delimiter + process.env.PATH,
        }),
        encoding: 'utf8',
    })
}

describe('attest mirror DOGE hub capability config', function () {
    it('gives the seated hub the canonical capability file a validator hub carries', function () {
        const coins = require(path.join(HUB, 'src', 'coins', 'index.js'))
        const canonical = coins.getCoinConfig('BTC', 'regtest').STAKING.CAPABILITIES
        const f = fixture()
        try {
            const result = runUp(f)
            assert.strictEqual(result.status, 0, result.stderr)
            const override = fs.readFileSync(path.join(f.root, PROJECT, 'compose.bridge-hub.yml'), 'utf8')
            const hub = yaml.load(override).services.hub
            assert.strictEqual(hub.environment.HUB_CAPABILITY_CONFIG, '/XChainHub/caps/capabilities.json')
            assert.deepStrictEqual(hub.volumes, ['./hub-caps:/XChainHub/caps:ro'])
            const written = JSON.parse(fs.readFileSync(
                path.join(f.root, PROJECT, 'hub-caps', 'capabilities.json'), 'utf8'))
            assert.deepStrictEqual(Object.keys(written.CAPABILITIES).sort(), Object.keys(canonical).sort())
            for (const [name, entry] of Object.entries(canonical))
                assert.strictEqual(written.CAPABILITIES[name].MIN_STAKE, String(entry.MIN_STAKE), name)
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
})
