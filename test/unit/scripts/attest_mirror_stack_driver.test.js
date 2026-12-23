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
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const nodeTest = require('node:test')
const yaml = require('js-yaml')

const describe = global.describe || nodeTest.describe
const it = global.it || nodeTest.it

const ROOT = path.resolve(__dirname, '..', '..', '..')
const DRIVER = path.join(ROOT, 'bin', 'attest-mirror-stack-driver.sh')
const BF6 = 'test/attestMirror/barrier_family/bf6_producer_follower_parity.test.js'
const VIEW_CHANGE = 'test/attestMirror/view_change/mixed_fleet_view_change.test.js'
const ROW_ROOT_ROLL = 'test/attestMirror/row_root_roll/row_root_rolling_upgrade.test.js'
const NODEPROOF = 'test/federation/multi_hub_node_proof.test.js'
const NODEPROOF_OVERRIDE = path.join(ROOT, 'test', 'federation', 'compose.nodeproof.yml')
const { GENESIS_VERIFIERS } = require('../../helpers/nodeProofIdentities')
const { DOGE_FEDERATION_HUB_SEED } = require('../../helpers/regtestHubIdentity')
const DOGE_FEDERATION_LEGS = [
    'test/federation/anchor_acceptance.test.js',
    'test/federation/anchor_degraded_archive.test.js',
    'test/federation/anchor_election.test.js',
    'test/federation/anchor_fold_acceptance.test.js',
    'test/federation/anchor_fold_falsification.test.js',
    'test/federation/flag_days/anchor_bundle_order.test.js',
    'test/federation/flag_days/archive_match_count.test.js',
]
const ALLOWED_PORT_ALIASES = new Set([
    ['NODE_HOST_PORT', 'BTC_NODE_HOST_PORT'],
    ['TRACKER_HOST_PORT', 'BTC_TRACKER_HOST_PORT'],
    ['DECODER_HOST_PORT', 'BTC_DECODER_HOST_PORT'],
    ['ENCODER_HOST_PORT', 'BTC_ENCODER_HOST_PORT'],
    ['INDEXER_HOST_PORT', 'BTC_INDEXER_HOST_PORT'],
    ['MINER_HOST_PORT', 'BTC_MINER_HOST_PORT'],
    ['HUB_HOST_PORT', 'HUB_A_HOST_PORT'],
].map(names => names.sort().join('|')))

function collectHubFailoverPorts (text) {
    const start = text.indexOf('setup_hub_failover() {')
    assert.notStrictEqual(start, -1, 'setup_hub_failover is missing')
    const end = text.indexOf('\ncase "$phase" in', start)
    const body = text.slice(start, end === -1 ? text.length : end)
    const ports = Array.from(body.matchAll(
        /"([A-Z][A-Z0-9_]*_HOST_PORT)=(?:\$\{base\}|\$\(\(base(?: \+ (\d+))?\)\))"/g),
        match => ({ name: match[1], offset: Number(match[2] || 0) }))
    assert.ok(ports.length > 0, 'setup_hub_failover contains no base-offset host ports')
    return ports
}

function assertUniqueHubFailoverPorts (text) {
    const namesByOffset = new Map()
    for (const port of collectHubFailoverPorts(text)) {
        const names = namesByOffset.get(port.offset) || []
        names.push(port.name)
        namesByOffset.set(port.offset, names)
    }
    for (const [offset, names] of namesByOffset) {
        const alias = names.length === 2 && ALLOWED_PORT_ALIASES.has(names.slice().sort().join('|'))
        if (names.length === 1 || alias) continue
        throw new Error(`offset +${offset} is shared by ${names.join(' and ')}`)
    }
}

function writeExecutable (file, contents) {
    fs.writeFileSync(file, contents)
    fs.chmodSync(file, 0o755)
}

function fixture () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attest-mirror-stack-driver-'))
    const log = path.join(root, 'run.log')
    const dockerState = path.join(root, 'docker-volume-ls-count')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    const runLeg = path.join(root, 'run-leg.sh')
    writeExecutable(runLeg, '#!/bin/sh\nprintf "%s\\n" "$*" > "$FAKE_DRIVER_LOG"\n')
    writeExecutable(path.join(root, 'setup-stack.sh'), [
        '#!/bin/sh',
        'printf "setup %s compose=%s\\n" "$*" "${COMPOSE_FILE:-}" >> "$FAKE_DRIVER_LOG"',
        'mkdir -p "$ATTEST_MIRROR_STACK_ROOT/$FAKE_EXPECTED_PROJECT"',
        '',
    ].join('\n'))
    writeExecutable(path.join(bin, 'sleep'), [
        '#!/bin/sh',
        'printf "sleep %s\\n" "$*" >> "$FAKE_DRIVER_LOG"',
        '',
    ].join('\n'))
    writeExecutable(path.join(bin, 'docker'), [
        '#!/bin/sh',
        'printf "docker %s\\n" "$*" >> "$FAKE_DRIVER_LOG"',
        'label="label=com.docker.compose.project=${FAKE_EXPECTED_PROJECT}"',
        'case "$1:$2" in',
        '    ps:-aq)',
        '        test "$3" = --filter && test "$4" = "$label" || exit 64',
        '        ;;',
        '    volume:ls)',
        '        test "$3" = -q && test "$4" = --filter && test "$5" = "$label" || exit 64',
        '        count=0',
        '        test ! -f "$FAKE_DOCKER_STATE" || read -r count < "$FAKE_DOCKER_STATE"',
        '        count=$((count + 1))',
        '        printf "%s\\n" "$count" > "$FAKE_DOCKER_STATE"',
        '        if test "$FAKE_DOCKER_MODE" = refuse || { test "$FAKE_DOCKER_MODE" = sweep && test "$count" -eq 1; }; then',
        '            printf "%s-db-data\\n" "$FAKE_EXPECTED_PROJECT"',
        '        fi',
        '        ;;',
        '    volume:rm|rm:-f)',
        '        ;;',
        '    compose:*)',
        '        ;;',
        '    *)',
        '        exit 65',
        '        ;;',
        'esac',
        '',
    ].join('\n'))
    return { root, log, dockerState, bin }
}

function runPhase (f, leg) {
    return spawnSync(DRIVER, ['run', '--stack', 'am-proof-1', '--slot', '0', '--leg', leg], {
        cwd: ROOT,
        env: Object.assign({}, process.env, {
            ATTEST_MIRROR_STACK_ROOT: f.root,
            FAKE_DRIVER_LOG: f.log,
        }),
        encoding: 'utf8',
    })
}

function runUp (f, options = {}) {
    const slot = options.slot || '0'
    const prefix = options.prefix || 'xca7'
    const project = prefix + (Number(slot) + 1)
    return spawnSync(DRIVER, ['up', '--stack', 'am-proof-1', '--slot', slot,
        '--leg', options.leg || 'test/attestMirror/zc5_flag_day.test.js'], {
        cwd: ROOT,
        env: Object.assign({}, process.env, {
            ATTEST_MIRROR_STACK_ROOT: f.root,
            ATTEST_MIRROR_STACK_PREFIX: prefix,
            FAKE_DOCKER_MODE: options.mode || 'clean',
            FAKE_DOCKER_STATE: f.dockerState,
            FAKE_DRIVER_LOG: f.log,
            FAKE_EXPECTED_PROJECT: project,
            PATH: f.bin + path.delimiter + process.env.PATH,
        }),
        encoding: 'utf8',
    })
}

function logLines (f) {
    return fs.readFileSync(f.log, 'utf8').trim().split('\n')
}

function registerMixedLegTests () {
    it('gives the mixed view-change leg the same prepared root as BF6, at create, run and remove', function () {
        const f = fixture()
        try {
            const run = runPhase(f, VIEW_CHANGE)
            assert.strictEqual(run.status, 0, run.stderr)
            const args = fs.readFileSync(f.log, 'utf8')
            assert.match(args, /BF6_MIXED_HUB_ROOT=/)
            assert.match(args, /xca71\/bf6-mixed\/am-proof-1/)
            const text = fs.readFileSync(DRIVER, 'utf8')
            assert.strictEqual(text.split('if is_mixed_leg; then').length - 1, 3, 'create, run and remove all gate on is_mixed_leg')
            assert.ok(text.includes('view_change_leg=' + VIEW_CHANGE))
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
}

function runRollPhase (f, phase, refs) {
    // A stand-in for node records the checkout calls, so no repository is cloned.
    const nodeBin = path.join(f.bin, 'fake-node')
    writeExecutable(nodeBin, '#!/bin/sh\nshift\nprintf "prepare %s\\n" "$*" >> "$FAKE_DRIVER_LOG"\n')
    return spawnSync(DRIVER, [phase, '--stack', 'am-proof-1', '--slot', '0', '--leg', ROW_ROOT_ROLL], {
        cwd: ROOT,
        env: Object.assign({}, process.env, {
            ATTEST_MIRROR_STACK_ROOT: f.root,
            ATTEST_MIRROR_NODE_BIN: nodeBin,
            FAKE_DOCKER_MODE: 'clean',
            FAKE_DOCKER_STATE: f.dockerState,
            FAKE_DRIVER_LOG: f.log,
            FAKE_EXPECTED_PROJECT: 'xca71',
            ROOT_ROLL_OLD_REF: '',
            ROOT_ROLL_NEW_REF: '',
            ROOT_ROLL_FLUSH_OLD_QUORUM: '',
            PATH: f.bin + path.delimiter + process.env.PATH,
        }, refs),
        encoding: 'utf8',
    })
}

function registerRowRootRollTests () {
    it('prepares one hub tree per named release for the rolling-upgrade leg, passes both, and removes both', function () {
        const f = fixture()
        try {
            const refs = { ROOT_ROLL_OLD_REF: 'v1.0.9', ROOT_ROLL_NEW_REF: 'fix-branch' }
            const up = runRollPhase(f, 'up', refs)
            assert.strictEqual(up.status, 0, up.stderr)
            const made = logLines(f).filter((line) => line.startsWith('prepare create'))
            assert.strictEqual(made.length, 2, made.join('\n'))
            assert.match(made[0], /--stack am-proof-1-root-old .*--ref v1\.0\.9$/)
            assert.match(made[1], /--stack am-proof-1-root-new .*--ref fix-branch$/)

            const run = runRollPhase(f, 'run', refs)
            assert.strictEqual(run.status, 0, run.stderr)
            const args = fs.readFileSync(f.log, 'utf8')
            assert.match(args, /ROOT_ROLL_OLD_HUB_ROOT=\S*\/xca71\/bf6-mixed\/am-proof-1-root-old /)
            assert.match(args, /ROOT_ROLL_NEW_HUB_ROOT=\S*\/xca71\/bf6-mixed\/am-proof-1-root-new /)
            assert.doesNotMatch(args, /BF6_MIXED_HUB_ROOT=/)

            const down = runRollPhase(f, 'down', refs)
            assert.strictEqual(down.status, 0, down.stderr)
            const removed = logLines(f).filter((line) => line.startsWith('prepare remove'))
            assert.deepStrictEqual(removed.map((line) => line.split('--stack ')[1]), ['am-proof-1-root-old', 'am-proof-1-root-new'])
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })

    it('defaults the old release to v1.0.10 and the new one to the hub the stack was built from', function () {
        const f = fixture()
        try {
            const up = runRollPhase(f, 'up', {})
            assert.strictEqual(up.status, 0, up.stderr)
            const made = logLines(f).filter((line) => line.startsWith('prepare create'))
            assert.strictEqual(made.length, 1, made.join('\n'))
            assert.match(made[0], /--ref v1\.0\.10$/)
            const run = runRollPhase(f, 'run', {})
            assert.strictEqual(run.status, 0, run.stderr)
            assert.match(fs.readFileSync(f.log, 'utf8'), /ROOT_ROLL_NEW_HUB_ROOT= /)
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
}

function registerPhaseTests () {
    it('passes the prepared real-checkout root only to BF6', function () {
        const f = fixture()
        try {
            const bf6 = runPhase(f, BF6)
            assert.strictEqual(bf6.status, 0, bf6.stderr)
            const bf6Args = fs.readFileSync(f.log, 'utf8')
            assert.match(bf6Args, /BF6_MIXED_HUB_ROOT=/)
            assert.match(bf6Args, /xca71\/bf6-mixed\/am-proof-1/)

            const other = runPhase(f, 'test/attestMirror/zc5_flag_day.test.js')
            assert.strictEqual(other.status, 0, other.stderr)
            assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /BF6_MIXED_HUB_ROOT=/)
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
}

function registerVolumeSweepTests () {
    it('sweeps a stale project volume before booting the replacement stack', function () {
        const f = fixture()
        try {
            const result = runUp(f, { mode: 'sweep' })
            assert.strictEqual(result.status, 0, result.stderr)
            const lines = logLines(f)
            const volumeRemove = lines.indexOf('docker volume rm xca71-db-data')
            const setup = lines.indexOf('setup 1 62100 compose=')
            assert.ok(volumeRemove >= 0, lines.join('\n'))
            assert.ok(setup > volumeRemove, lines.join('\n'))
            assert.strictEqual(lines.filter(line => line === 'sleep 2').length, 1)
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })

    it('retries ten times and refuses to boot while a stale volume survives', function () {
        const f = fixture()
        try {
            const result = runUp(f, { mode: 'refuse' })
            assert.strictEqual(result.status, 1, result.stderr)
            assert.match(result.stderr, /stack slot xca71 still holds volumes after cleanup; refusing to boot over them/)
            const lines = logLines(f)
            assert.strictEqual(lines.filter(line => line === 'docker volume rm xca71-db-data').length, 10)
            assert.strictEqual(lines.filter(line => line.startsWith('docker volume ls ')).length, 11)
            assert.strictEqual(lines.filter(line => line === 'sleep 2').length, 10)
            assert.strictEqual(lines.filter(line => line.startsWith('setup ')).length, 0)
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
}

function registerLookupScopeTests () {
    it('scopes every stale-resource lookup to the selected project label', function () {
        const f = fixture()
        try {
            const result = runUp(f, { prefix: 'guard-', slot: '2' })
            assert.strictEqual(result.status, 0, result.stderr)
            const lookups = logLines(f).filter(line =>
                line.startsWith('docker ps ') || line.startsWith('docker volume ls '))
            assert.deepStrictEqual(lookups, [
                'docker ps -aq --filter label=com.docker.compose.project=guard-3',
                'docker volume ls -q --filter label=com.docker.compose.project=guard-3',
                'docker volume ls -q --filter label=com.docker.compose.project=guard-3',
            ])
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })
}

function registerSeedAndPathTests () {
    it('adds the genesis verifier override only to the NODEPROOF stack', function () {
        const nodeproof = fixture()
        const ordinary = fixture()
        try {
            const nodeproofResult = runUp(nodeproof, { leg: NODEPROOF })
            assert.strictEqual(nodeproofResult.status, 0, nodeproofResult.stderr)
            assert.ok(logLines(nodeproof).includes('setup 1 62100 compose=' +
                path.join(nodeproof.root, 'compose.yml') + ':' + NODEPROOF_OVERRIDE))

            const ordinaryResult = runUp(ordinary)
            assert.strictEqual(ordinaryResult.status, 0, ordinaryResult.stderr)
            assert.ok(logLines(ordinary).includes('setup 1 62100 compose='))
        } finally {
            fs.rmSync(nodeproof.root, { recursive: true, force: true })
            fs.rmSync(ordinary.root, { recursive: true, force: true })
        }
    })

    it('keeps the NODEPROOF Compose override aligned with the fixed verifier set', function () {
        const override = fs.readFileSync(NODEPROOF_OVERRIDE, 'utf8')
        assert.match(override, new RegExp('FULLNODE_GENESIS_VERIFIERS: ' + GENESIS_VERIFIERS.join(',')))
        assert.doesNotMatch(override, /ltc-indexer|doge-indexer/)
    })

    it('seed phase hands run-leg.sh a reseed spec that exists on disk', function () {
        const f = fixture()
        try {
            const result = spawnSync(DRIVER, ['seed', '--stack', 'am-proof-1', '--slot', '0',
                '--leg', 'test/attestMirror/zc5_flag_day.test.js'], {
                cwd: ROOT,
                env: Object.assign({}, process.env, { ATTEST_MIRROR_STACK_ROOT: f.root, FAKE_DRIVER_LOG: f.log }),
                encoding: 'utf8',
            })
            assert.strictEqual(result.status, 0, result.stderr)
            const args = fs.readFileSync(f.log, 'utf8').trim().split(/\s+/)
            assert.strictEqual(args[0], 'am-proof-1-seed')
            assert.strictEqual(args[3], 'test/tools/reseed_attestation_roster.test.js')
            assert.ok(fs.existsSync(path.join(ROOT, args[3])), 'seed spec missing: ' + args[3])
        } finally {
            fs.rmSync(f.root, { recursive: true, force: true })
        }
    })

    it('every test/ path the driver names exists on disk', function () {
        const named = fs.readFileSync(DRIVER, 'utf8').match(/test\/[A-Za-z0-9_./-]+\.js/g) || []
        assert.ok(named.length > 0, 'the driver names no test/ path, so this check reads nothing')
        const missing = named.filter((rel) => !fs.existsSync(path.join(ROOT, rel)))
        assert.deepStrictEqual(missing, [], 'driver names a test path that does not exist')
    })
}

function registerDogeFederationStackTests () {
    it('recreates the hub only for the seven DOGE federation stacks', function () {
        for (const leg of DOGE_FEDERATION_LEGS) {
            const f = fixture()
            try {
                const result = runUp(f, { leg })
                assert.strictEqual(result.status, 0, result.stderr)
                const compose = logLines(f).filter(line => line.startsWith('docker compose '))
                assert.strictEqual(compose.length, 1, leg)
                assert.match(compose[0], /up -d --wait hub$/)
                const override = fs.readFileSync(path.join(f.root, 'xca71', 'compose.bridge-hub.yml'), 'utf8')
                assert.match(override, /HUB_NETWORK: "regtest"/)
                assert.match(override, /ORACLE_EPOCH_START: "1704067200000"/)
                assert.match(override, /P2P_VALIDATOR_ADDR: "ws:\/\/hub:10001"/)
                assert.match(override, new RegExp('SIGNING_PRIVKEY_HEX: "' + DOGE_FEDERATION_HUB_SEED + '"'))
                assert.match(override, /DOGE_INDEXER_URL: "http:\/\/doge-indexer:3004"/)
                const env = yaml.load(override).services.hub.environment
                assert.strictEqual(typeof env.SIGNING_PRIVKEY_HEX, 'string', leg)
                assert.strictEqual(env.SIGNING_PRIVKEY_HEX.length, 64, leg)
            } finally {
                fs.rmSync(f.root, { recursive: true, force: true })
            }
        }

        const ordinary = fixture()
        try {
            const result = runUp(ordinary)
            assert.strictEqual(result.status, 0, result.stderr)
            assert.strictEqual(logLines(ordinary).filter(line => line.startsWith('docker compose ')).length, 0)
            assert.strictEqual(fs.existsSync(path.join(
                ordinary.root, 'xca71', 'compose.bridge-hub.yml')), false)
        } finally {
            fs.rmSync(ordinary.root, { recursive: true, force: true })
        }
    })
}

function registerHubFailoverPortTests () {
    const driver = fs.readFileSync(DRIVER, 'utf8')

    it('assigns every hub-failover service a unique host-port offset', function () {
        assert.doesNotThrow(() => assertUniqueHubFailoverPorts(driver))
    })

    it('reports both host-port names and their shared offset', function () {
        const fixture = `setup_hub_failover() {
"EXPLORER_HTTP_HOST_PORT=$((base + 7))"
"BTC_CONTROL_INDEXER_HOST_PORT=$((base + 7))"
}`
        assert.throws(() => assertUniqueHubFailoverPorts(fixture), error =>
            error.message.includes('EXPLORER_HTTP_HOST_PORT') &&
            error.message.includes('BTC_CONTROL_INDEXER_HOST_PORT') &&
            error.message.includes('+7'))
    })

    it('routes the BTC, LTC, and DOGE rehearsal explorer ports to the explorer service', function () {
        const ports = new Map(collectHubFailoverPorts(driver).map(port => [port.name, port.offset]))
        assert.strictEqual(ports.get('EXPLORER_HTTP_HOST_PORT'), 7)
        assert.strictEqual(ports.get('LTC_EXPLORER_HTTP_HOST_PORT'), 14)
        assert.strictEqual(ports.get('DOGE_EXPLORER_HTTP_HOST_PORT'), 20)
        assert.notStrictEqual(ports.get('LTC_INDEXER_HOST_PORT'), 14)
        assert.notStrictEqual(ports.get('DOGE_INDEXER_HOST_PORT'), 20)

        const overrideStart = driver.indexOf('explorer_override=${stack_dir}/compose.explorer-ports.yml')
        const overrideEnd = driver.indexOf('\n    set -- --env-file', overrideStart)
        assert.ok(overrideStart >= 0 && overrideEnd > overrideStart, 'explorer port override is missing')
        const override = driver.slice(overrideStart, overrideEnd)
        assert.match(override, /'  explorer:'[\s\S]*LTC_EXPLORER_HTTP_HOST_PORT[\s\S]*DOGE_EXPLORER_HTTP_HOST_PORT/)
    })
}

describe('attest-mirror concrete stack driver', function () {
    registerPhaseTests()
    registerMixedLegTests()
    registerRowRootRollTests()
    registerVolumeSweepTests()
    registerLookupScopeTests()
    registerSeedAndPathTests()
    registerDogeFederationStackTests()
    registerHubFailoverPortTests()
})
