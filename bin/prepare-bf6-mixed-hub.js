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
const { execFileSync } = require('child_process')

const MIXED_HUB_REVISION = '529ebe7aedb19ed150aedc294369da78f0280892'
const MARKER = '.bf6-mixed-checkout.json'

function git (args, options) {
    return execFileSync('git', args, Object.assign({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }, options || {})).trim()
}

function isCheckout (repo, allowGitFile) {
    const dotGit = path.join(repo, '.git')
    if (!fs.existsSync(dotGit)) return false
    if (!fs.statSync(dotGit).isDirectory() && !allowGitFile) return false
    try {
        return git(['-C', repo, 'rev-parse', '--is-inside-work-tree']) === 'true'
    } catch (_) {
        return false
    }
}

function repositorySource (buildHub, explicitSource) {
    if (explicitSource) {
        const source = path.resolve(explicitSource)
        assert.ok(isCheckout(source, true), source + ' is not a real git checkout')
        return source
    }
    if (isCheckout(buildHub)) return buildHub
    return upstreamRepository(buildHub)
}

function upstreamRepository (buildHub) {
    const pkg = JSON.parse(fs.readFileSync(path.join(buildHub, 'package.json'), 'utf8'))
    const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository && pkg.repository.url
    assert.ok(repository, buildHub + '/package.json has no repository source')
    return repository
}

function hasCommit (repo, revision) {
    try {
        git(['-C', repo, 'cat-file', '-e', revision + '^{commit}'])
        return true
    } catch (_) {
        return false
    }
}

// The commit `ref` names, resolved before anything is cloned: a branch keeps its short name
// only in the repository it lives in, and a clone sees it as a remote branch.
function resolveRevision (source, ref, upstream) {
    assert.match(ref, /^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'unsafe hub source ref ' + ref)
    const local = isCheckout(source, true)
    if (local) {
        for (const name of [ref, 'refs/remotes/origin/' + ref]) {
            try {
                return git(['-C', source, 'rev-parse', '--verify', '--quiet', name + '^{commit}'])
            } catch (_) { /* the next spelling may resolve */ }
        }
    }
    if (/^[0-9a-f]{40}$/.test(ref)) return ref
    const remote = local ? upstream() : source
    const lines = git(['ls-remote', remote, ref, ref + '^{}']).split('\n').filter(Boolean)
    // An annotated tag lists its own object first and the commit it peels to second.
    const chosen = lines.find(line => line.endsWith('^{}')) || lines[0]
    assert.ok(chosen, 'hub source ref ' + ref + ' is in neither ' + source + ' nor ' + remote)
    return chosen.split('\t')[0]
}

// A shallow source lacks older commits and a clone lacks unadvertised ones, so ask the
// source for the one commit and then the hub's declared upstream.
function fetchCommit (hub, source, upstream, revision) {
    if (hasCommit(hub, revision)) return
    for (const from of [() => source, upstream]) {
        try {
            git(['-C', hub, 'fetch', '--quiet', '--depth', '1', from(), revision])
        } catch (_) { /* the next remote may hold it */ }
        if (hasCommit(hub, revision)) return
    }
    throw new Error('hub commit ' + revision + ' is in neither ' + source + ' nor the hub upstream')
}

function targetPaths (workspace, stack) {
    assert.match(stack, /^[a-zA-Z0-9_-]+$/, 'unsafe attest-mirror stack id')
    const parent = path.resolve(workspace, 'bf6-mixed')
    const root = path.join(parent, stack)
    return { parent, root, hub: path.join(root, 'xchain-hub'), marker: path.join(root, MARKER) }
}

function createMixedCheckout (config) {
    const paths = targetPaths(config.workspace, config.stack)
    assert.ok(!fs.existsSync(paths.root), paths.root + ' already exists; the previous BF6 checkout was not removed')
    const buildHub = path.resolve(config.buildHub)
    const modules = path.resolve(config.modules || path.join(buildHub, 'node_modules'))
    assert.ok(fs.existsSync(modules), modules + ' does not exist; the mixed hub needs installed dependencies')
    const source = repositorySource(buildHub, config.source)
    const upstream = () => upstreamRepository(buildHub)
    const revision = config.ref ? resolveRevision(source, config.ref, upstream) : MIXED_HUB_REVISION

    fs.mkdirSync(paths.parent, { recursive: true })
    try {
        // Persisted in the clone so no detached auto-gc writes into the tree while it is removed.
        git(['clone', '--config', 'gc.auto=0', '--config', 'maintenance.auto=false', '--no-checkout', '--quiet', source, paths.hub])
        fetchCommit(paths.hub, source, upstream, revision)
        git(['-C', paths.hub, 'checkout', '--detach', '--quiet', revision])
        const head = git(['-C', paths.hub, 'rev-parse', 'HEAD'])
        assert.strictEqual(head, revision, 'mixed hub checkout resolved to the wrong revision')
        fs.symlinkSync(fs.realpathSync(modules), path.join(paths.hub, 'node_modules'), 'dir')
        fs.writeFileSync(paths.marker, JSON.stringify(Object.assign(
            { version: 1, stack: config.stack, revision: head }, config.ref ? { ref: config.ref } : {})) + '\n')
        return paths.root
    } catch (error) {
        if (fs.existsSync(paths.root)) fs.rmSync(paths.root, { recursive: true, force: true })
        throw error
    }
}

function removeMixedCheckout (config) {
    const paths = targetPaths(config.workspace, config.stack)
    if (!fs.existsSync(paths.root)) return false
    assert.ok(fs.existsSync(paths.marker), paths.root + ' has no BF6 checkout marker; refusing to remove it')
    const marker = JSON.parse(fs.readFileSync(paths.marker, 'utf8'))
    assert.strictEqual(marker.stack, config.stack, paths.marker + ' belongs to a different stack')
    // A checkout made from a ref records it, because the ref may have moved since.
    if (marker.ref) assert.match(String(marker.revision), /^[0-9a-f]{40}$/, paths.marker + ' names no revision')
    else assert.strictEqual(marker.revision, MIXED_HUB_REVISION, paths.marker + ' names an unexpected revision')
    // Delete the checkout first and the marker last. A recursive delete that fails
    // midway (a late git writer, a busy filesystem) must leave the marker so the
    // retry still passes the safety check instead of failing as an unmarked tree.
    fs.rmSync(paths.hub, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    fs.rmSync(paths.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    return true
}

function parseArgs (argv) {
    const args = argv.slice()
    const action = args.shift()
    const values = {}
    while (args.length > 0) {
        const key = args.shift()
        assert.ok(/^--[a-z-]+$/.test(key) && args.length > 0, 'bad BF6 checkout argument ' + key)
        values[key.slice(2)] = args.shift()
    }
    assert.ok(action === 'create' || action === 'remove', 'BF6 checkout action must be create or remove')
    assert.ok(values.workspace, '--workspace is required')
    assert.ok(values.stack, '--stack is required')
    if (action === 'create') assert.ok(values['build-hub'], '--build-hub is required')
    return {
        action,
        config: {
            workspace: values.workspace,
            stack: values.stack,
            buildHub: values['build-hub'],
            ref: values.ref,
            source: process.env.ATTEST_MIRROR_HUB_GIT_SOURCE,
            modules: process.env.ATTEST_MIRROR_HUB_NODE_MODULES,
        },
    }
}

function main () {
    const parsed = parseArgs(process.argv.slice(2))
    if (parsed.action === 'create') {
        process.stdout.write(createMixedCheckout(parsed.config) + '\n')
    } else {
        removeMixedCheckout(parsed.config)
    }
}

module.exports = {
    MIXED_HUB_REVISION,
    MARKER,
    isCheckout,
    repositorySource,
    resolveRevision,
    targetPaths,
    createMixedCheckout,
    removeMixedCheckout,
    parseArgs,
}

if (require.main === module) {
    try {
        main()
    } catch (error) {
        process.stderr.write(error.message + '\n')
        process.exitCode = 1
    }
}
