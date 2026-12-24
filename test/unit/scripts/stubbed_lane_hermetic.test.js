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

// The stubbed integration lane (package.json `test:integration:stubbed`, and the
// phase-2 mutation spec built on it) must stay hermetic: a live suite in it skips
// itself on a host without Docker and the lane still reports a number. A live
// suite split into a same-named `<root>.test/` directory lands one directory deep,
// exactly where the stubbed glob looks, so these guards resolve the real selection
// with mocha's own file collector (support/mocha_selection) and check it by
// location and by content. They also pin the other half of that exclusion: every
// split part of a live root is reached from its root, or excluding its directory
// drops it from every lane.

const assert = require('assert')
const fs     = require('fs')
const path   = require('path')
const { pathToFileURL } = require('url')
const { resolveSelection } = require('./support/mocha_selection')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const INTEGRATION_DIR = path.join(REPO_ROOT, 'test', 'integration')
const LIVE_MARKERS = /require\([^)]*\b(disposableHubDb|multiValidatorHubHelper)\b/
const HERMETIC_DIRS = ['database', 'errors', 'helpers', 'parity', 'pipeline', 'setup', 'state']
const HERMETIC_SPECS = HERMETIC_DIRS.map(dir => `test/integration/${dir}/**/*.test.js`)

// Read the spec and --ignore globs out of the npm stubbed script.
function stubbedScriptConfig() {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
    const script = pkg.scripts['test:integration:stubbed']
    const ignore = [...script.matchAll(/--ignore\s+'([^']+)'/g)].map(m => m[1])
    const spec = [...script.matchAll(/'([^']+)'/g)].map(m => m[1]).filter(g => !ignore.includes(g))
    return { spec, ignore }
}

function stubbedScriptSelection() {
    const { spec, ignore } = stubbedScriptConfig()
    return resolveSelection(spec, ignore)
}

// Local relative requires of one file, resolved to absolute .js paths.
function localRequires(file) {
    const src = fs.readFileSync(file, 'utf8')
    return [...src.matchAll(/require\((['"])(\.{1,2}\/[^'"]+)\1\)/g)]
        .map(m => path.resolve(path.dirname(file), m[2]))
        .map(p => (p.endsWith('.js') ? p : p + '.js'))
        .filter(p => fs.existsSync(p))
}

// Every file reachable from `entry` through local relative requires.
function reachableFrom(entry) {
    const seen = new Set([entry])
    const queue = [entry]
    while (queue.length) {
        for (const next of localRequires(queue.shift())) {
            if (!seen.has(next)) { seen.add(next); queue.push(next) }
        }
    }
    return seen
}

describe('stubbed integration lane stays hermetic', () => {

    it('places both mutation sandboxes beside the repo with sibling skips forbidden', async () => {
        const phase1 = (await import(pathToFileURL(path.join(REPO_ROOT, 'stryker.config.mjs')).href)).default
        const phase2 = (await import(pathToFileURL(path.join(REPO_ROOT, 'test', 'mutation', 'stryker.phase2.config.mjs')).href)).default
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))

        assert.strictEqual(phase1.inPlace, undefined)
        assert.strictEqual(phase2.inPlace, undefined)
        assert.strictEqual(phase1.tempDirName, '..')
        assert.strictEqual(phase2.tempDirName, '..')
        for (const name of ['test:mutate', 'test:mutate:integration', 'test:mutate:dry-run']) {
            assert.match(pkg.scripts[name], /^env XCHAIN_REQUIRE_SIBLINGS=1 /,
                name + ' permits sibling-dependent suites to skip')
        }
    })

    it('names only the pinned hermetic integration directories', () => {
        const { spec, ignore } = stubbedScriptConfig()
        assert.deepStrictEqual(spec, HERMETIC_SPECS)
        assert.deepStrictEqual(ignore, [])
    })

    it('selects no split-part directory and no file that requires a live helper', () => {
        const files = stubbedScriptSelection()
        assert.ok(files.length > 0, 'the stubbed lane resolved to no files, so it proves nothing')
        const splitParts = files.filter(f => /^test\/integration\/[^/]+\.test\//.test(f))
        assert.deepStrictEqual(splitParts, [],
            'the stubbed lane selects split parts of live suites:\n  ' + splitParts.join('\n  '))
        const live = files.filter(f => LIVE_MARKERS.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')))
        assert.deepStrictEqual(live, [],
            'the stubbed lane selects files that provision a live database or hub mesh:\n  ' + live.join('\n  '))
    })

    it('phase-2 mutation spec resolves to the same integration files as the npm script', async () => {
        const config = (await import(pathToFileURL(path.join(REPO_ROOT, 'test', 'mutation', 'stryker.phase2.config.mjs')).href)).default
        const { spec, ignore = [] } = config.mochaOptions
        const integration = resolveSelection(spec, ignore).filter(f => f.startsWith('test/integration/'))
        assert.deepStrictEqual(integration, stubbedScriptSelection(),
            'test/mutation/stryker.phase2.config.mjs and package.json test:integration:stubbed select different integration files')
    })

    it('phase-2 mutation spec pins the hermetic directories with no glob or ignore', async () => {
        const config = (await import(pathToFileURL(path.join(REPO_ROOT, 'test', 'mutation', 'stryker.phase2.config.mjs')).href)).default
        const { spec, ignore = [] } = config.mochaOptions
        assert.deepStrictEqual(spec.filter(g => g.startsWith('test/integration/')), HERMETIC_SPECS)
        assert.deepStrictEqual(ignore.filter(g => !g.startsWith('test/unit/')), [])
    })

    it('mutation runs leave out only the named source-text tests', async () => {
        const load = async rel => import(pathToFileURL(path.join(REPO_ROOT, rel)).href)
        const { SOURCE_TEXT_FILES, SOURCE_TEXT_TESTS, SOURCE_TEXT_GREP } = await load('test/mutation/source_text_tests.mjs')
        for (const rel of ['stryker.config.mjs', 'test/mutation/stryker.phase2.config.mjs']) {
            const { ignore, grep } = (await load(rel)).default.mochaOptions
            assert.deepStrictEqual({ ignore, grep }, { ignore: SOURCE_TEXT_FILES, grep: SOURCE_TEXT_GREP }, rel)
        }
        for (const file of SOURCE_TEXT_FILES) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), file + ' is gone')
        for (const [file, titles] of Object.entries(SOURCE_TEXT_TESTS)) {
            const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
            for (const title of titles) assert.ok(source.includes(title), file + ' no longer has: ' + title)
        }
    })

    it('every split part of a live root is reached from that root', () => {
        const orphans = []
        for (const dir of fs.readdirSync(INTEGRATION_DIR).filter(d => d.endsWith('.integration.test'))) {
            const root = path.join(INTEGRATION_DIR, dir + '.js')
            const reached = fs.existsSync(root) ? reachableFrom(root) : new Set()
            for (const part of fs.readdirSync(path.join(INTEGRATION_DIR, dir)).filter(f => f.endsWith('.test.js'))) {
                if (!reached.has(path.join(INTEGRATION_DIR, dir, part))) orphans.push(dir + '/' + part)
            }
        }
        assert.deepStrictEqual(orphans, [],
            'split parts that no root requires run in no lane once the stubbed lane ignores them:\n  '
            + orphans.join('\n  '))
    })
})
