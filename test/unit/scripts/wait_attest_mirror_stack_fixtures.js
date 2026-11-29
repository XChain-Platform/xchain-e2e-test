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

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')

const HELPER = path.join(__dirname, '..', '..', '..', 'bin', 'wait-attest-mirror-stack.js')

function useStackFixture (healthyBody) {
    let fixtureRoot

    beforeEach(function () {
        fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'attest-mirror-ready-'))
        fs.mkdirSync(path.join(fixtureRoot, 'bin'))
        fs.copyFileSync(HELPER, path.join(fixtureRoot, 'bin', 'wait-attest-mirror-stack.js'))
    })

    afterEach(function () {
        fs.rmSync(fixtureRoot, { recursive: true, force: true })
    })

    function runFixture (env) {
        return spawnSync(process.execPath, [path.join(fixtureRoot, 'bin', 'wait-attest-mirror-stack.js')], {
            cwd: fixtureRoot,
            env: Object.assign({}, env),
            encoding: 'utf8',
        })
    }

    function installFakeMariadb () {
        const moduleDir = path.join(fixtureRoot, 'node_modules', 'mariadb')
        fs.mkdirSync(moduleDir, { recursive: true })
        fs.writeFileSync(path.join(moduleDir, 'index.js'), [
            "'use strict'",
            'global.fetch = async () => ({ ok: true, json: async () => (' + JSON.stringify(healthyBody) + ') })',
            'module.exports = {',
            '    createConnection: async () => ({',
            '        query: async () => [{ n: 8 }],',
            '        end: async () => {},',
            '    }),',
            '}',
            '',
        ].join('\n'))
    }

    return { fixtureRoot: () => fixtureRoot, runFixture, installFakeMariadb }
}

function committedSqlFiles (sqlDir) {
    const root = execFileSync('git', ['-C', sqlDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
    const prefix = path.relative(root, fs.realpathSync(sqlDir))
    const names = execFileSync('git', ['-C', root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', prefix], { encoding: 'utf8' })
        .trim().split('\n').filter((name) => name.endsWith('.sql'))
    return names.map((name) => execFileSync('git', ['-C', root, 'show', 'HEAD:' + name], { encoding: 'utf8' }))
}

module.exports = { committedSqlFiles, useStackFixture }
