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

// Resolve a mocha spec/ignore selection from inside a running suite. Mocha's own
// collector reads globs against the process cwd and, when nothing matches, prints
// "No test files found" and calls process.exit(1): called in-process that kills
// the whole run mid-way with no summary. Anchoring every glob at the repo root
// removes the cwd dependence, and an empty result throws so the calling test
// fails by name while the rest of the run finishes.

const path = require('path')
const collectFiles = require('mocha/lib/cli/collect-files.cjs')

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')

function anchor(glob, root) {
    return path.isAbsolute(glob) ? glob : path.join(root, glob)
}

// Sorted repo-relative paths for a spec selection; throws when it matches nothing.
function resolveSelection(spec, ignore = [], root = REPO_ROOT) {
    const out = collectFiles({
        spec: spec.map(glob => anchor(glob, root)),
        ignore: ignore.map(glob => anchor(glob, root)),
        extension: ['js'],
        file: [],
        recursive: false,
        sort: false,
        allowEmpty: true
    })
    const files = (Array.isArray(out) ? out : out.files)
        .map(file => path.relative(root, file).split(path.sep).join('/'))
        .sort()
    if (files.length === 0)
        throw new Error('no test files matched ' + JSON.stringify(spec) + ' under ' + root)
    return files
}

module.exports = { resolveSelection }
