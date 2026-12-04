'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert       = require('assert');
const childProcess = require('child_process');
const fs           = require('fs');
const path         = require('path');

const root    = path.resolve(__dirname, '..', '..', '..');
const tmpRoot = path.join(root, 'tmp');

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function run(command, args, cwd, env) {
    return childProcess.spawnSync(command, args, {
        cwd,
        env,
        encoding: 'utf8',
    });
}

describe('Dockerfile staged sibling lock refresh', function () {
    let fixture;
    let env;

    beforeEach(function () {
        fs.mkdirSync(tmpRoot, { recursive: true });
        fixture = fs.mkdtempSync(path.join(tmpRoot, 'dockerfile-sibling-lock-'));
        env = {
            ...process.env,
            PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
            npm_config_cache: path.join(fixture, 'npm-cache'),
        };

        fs.mkdirSync(path.join(fixture, 'fixture-sibling'));
        fs.mkdirSync(path.join(fixture, 'fixture-transitive'));
        writeJson(path.join(fixture, 'package.json'), {
            name: 'fixture-root',
            version: '1.0.0',
            private: true,
            dependencies: {
                'fixture-sibling': 'file:./fixture-sibling',
            },
        });
        writeJson(path.join(fixture, 'fixture-sibling', 'package.json'), {
            name: 'fixture-sibling',
            version: '1.0.0',
        });
        writeJson(path.join(fixture, 'fixture-transitive', 'package.json'), {
            name: 'fixture-transitive',
            version: '1.0.0',
        });

        const locked = run('npm', [
            'install',
            '--package-lock-only',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
        ], fixture, env);
        assert.strictEqual(locked.status, 0, locked.stderr || locked.stdout);

        writeJson(path.join(fixture, 'fixture-sibling', 'package.json'), {
            name: 'fixture-sibling',
            version: '1.0.0',
            dependencies: {
                'fixture-transitive': 'file:../fixture-transitive',
            },
        });
    });

    afterEach(function () {
        fs.rmSync(fixture, { recursive: true, force: true });
    });

    it('refreshes a stale lock before the clean install', function () {
        const staleInstall = run('npm', ['ci'], fixture, env);
        assert.notStrictEqual(staleInstall.status, 0, 'plain npm ci unexpectedly accepted the stale lock');
        assert.match(staleInstall.stderr + staleInstall.stdout, /fixture-transitive/);

        const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
        const installLines = dockerfile.split(/\r?\n/)
            .filter((line) => /^RUN npm (?:install|ci)\b/.test(line));
        assert.strictEqual(installLines.length, 1, 'expected one Dockerfile npm install RUN line');

        const command = installLines[0].replace(/^RUN\s+/, '');
        const installed = run('/bin/sh', ['-c', command], fixture, env);
        assert.strictEqual(installed.status, 0, installed.stderr || installed.stdout);

        const lock = JSON.parse(fs.readFileSync(path.join(fixture, 'package-lock.json'), 'utf8'));
        assert.ok(lock.packages['node_modules/fixture-transitive']);
    });
});
