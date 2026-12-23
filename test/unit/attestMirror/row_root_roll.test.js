// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const EventEmitter = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROLL = '../../attestMirror/helpers/row_root_roll/'
const config = require(ROLL + 'config')
const prices = require(ROLL + 'price_rows')
const { measureFrames, frameProblem } = require(ROLL + 'frame_probe')
const socketLog = require(ROLL + 'socket_log')
const verdicts = require(ROLL + 'verdicts')

const BUILD_HUB = path.resolve(__dirname, '..', '..', '..', '..', 'xchain-hub')
const A = '127.0.0.1:7001'
const B = '127.0.0.1:7002'

const fakeProc = () => ({ stdout: new EventEmitter(), stderr: new EventEmitter() })
const weights = (list, total) => ({
    byHub: Object.fromEntries(list.map((w, i) => [i, BigInt(w)])),
    total: BigInt(total === undefined ? list.reduce((a, b) => a + b, 0) : total)
})

describe('row-root roll: reading which hub sent an oversize frame', function () {
    it('reads both socket directions, the receiver error and the two guards of the new release', function () {
        const lines = [
            ['t INFO Inbound ws closed from ' + A + ' (code=1009, reason="")', { kind: 'closed', side: 'inbound', peer: A, code: 1009 }],
            ['Peer disconnected: ' + B + ' (code=1006, reason="")', { kind: 'closed', side: 'outbound', peer: B, code: 1006 }],
            ['Inbound peer error: RangeError: Max payload size exceeded', { kind: 'payload_error' }],
            ['P2P: refusing oversized outbound frame (300000 bytes, limit 262144)', { kind: 'refused_send', bytes: 300000 }],
            ['P2P: dropping oversized inbound XANCROWS frame (300001 bytes)', { kind: 'dropped_inbound', type: 'XANCROWS', bytes: 300001 }],
            ['Inbound peer error: Error: read ECONNRESET', null],
            ['Connected to peer: ' + A, null]
        ]
        for (const [line, event] of lines) assert.deepStrictEqual(socketLog.parseSocketLine(line), event)
    })

    it('blames the sender, which sees 1009, and never the receiver, which sees 1006', function () {
        const sender = [{ kind: 'closed', side: 'inbound', peer: B, code: 1009 }, { kind: 'closed', side: 'outbound', peer: A, code: 1009 },
            { kind: 'closed', side: 'outbound', peer: A, code: 1009 }]
        const receiver = [{ kind: 'payload_error' }, { kind: 'closed', side: 'inbound', peer: A, code: 1006 }]
        assert.deepStrictEqual(socketLog.peersThatRefusedUs(sender), [A, B])
        assert.strictEqual(socketLog.oversizeSends(sender).length, 3)
        assert.deepStrictEqual(socketLog.oversizeSends(receiver), [])
        assert.strictEqual(socketLog.payloadErrors(receiver), 1)
        assert.strictEqual(socketLog.oversizeSends([{ kind: 'refused_send', bytes: 1 }]).length, 1, 'a refused send is a lost frame')
    })

    it('joins split chunks per stream and keeps recording across a restart', function () {
        const recorder = socketLog.createSocketRecorder()
        const first = fakeProc()
        recorder.attach(first)
        first.stdout.emit('data', 'Peer disconnected: ' + A)
        first.stderr.emit('data', 'Inbound peer error: RangeError: Max payload')
        first.stdout.emit('data', ' (code=1009, reason="")\n')
        first.stderr.emit('data', ' size exceeded\n')
        const mark = recorder.mark()
        const second = fakeProc()
        recorder.attach(second)
        second.stdout.emit('data', 'Peer disconnected: ' + B + ' (code=1006, reason="")\n')
        assert.deepStrictEqual(recorder.since(0).map((e) => e.kind), ['closed', 'payload_error', 'closed'])
        assert.deepStrictEqual(recorder.since(mark).map((e) => e.peer), [B])
        assert.throws(() => recorder.attach(null), /no hub process/)
    })
})

describe('row-root roll: the judgements of the drill', function () {
    it('upgrades the author first', function () {
        assert.deepStrictEqual(verdicts.upgradeOrder(5, 3), [3, 0, 1, 2, 4])
        assert.throws(() => verdicts.upgradeOrder(5, 5), /not one of the 5 hubs/)
    })

    it('needs strictly more than two thirds of the whole signing set', function () {
        assert.strictEqual(verdicts.formsQuorum(weights([1, 1, 1]), [0, 1]), false)
        assert.strictEqual(verdicts.formsQuorum(weights([1, 1, 1, 1, 1]), [0, 1, 2, 3]), true)
        assert.strictEqual(verdicts.formsQuorum(weights([1, 1, 1, 1, 1], 8), [0, 1, 2, 3, 4]), false, 'foreign stake counts')
    })

    it('holds the old publishers back only while they form a quorum alone, unless asked to drive that window', function () {
        const equal = weights([1, 1, 1, 1, 1])
        assert.deepStrictEqual(verdicts.hubsToFlush({ weights: equal, upgraded: [2] }), { exposed: true, hubs: [2] })
        assert.deepStrictEqual(verdicts.hubsToFlush({ weights: equal, upgraded: [2], flushOldQuorum: true }),
            { exposed: true, hubs: [0, 1, 2, 3, 4] })
        assert.deepStrictEqual(verdicts.hubsToFlush({ weights: equal, upgraded: [2, 0] }), { exposed: false, hubs: [0, 1, 2, 3, 4] })
        const heavy = weights([1, 1, 10, 1, 10])
        assert.strictEqual(verdicts.hubsToFlush({ weights: heavy, upgraded: [0, 1] }).exposed, true, 'stake decides, not the count')
    })

    it('names a sequence anchored by two transactions, and not one transaction read twice', function () {
        const once = [{ seq: 4, txid: 'x' }, { seq: 4, txid: 'x' }, { seq: 5, txid: 'y' }]
        assert.deepStrictEqual(verdicts.repeatedSequences(once), [])
        assert.deepStrictEqual(verdicts.repeatedSequences(once.concat({ seq: 4, txid: 'a' })), [{ seq: 4, txids: ['a', 'x'] }])
    })

    it('reports a missing batch and each differing field, across number spellings', function () {
        const expected = { status: 'anchored', batch_seq: 7 }
        assert.deepStrictEqual(verdicts.batchFaults({ 0: { status: 'anchored', batch_seq: 7n } }, expected), [])
        assert.deepStrictEqual(verdicts.batchFaults({ 0: null, 1: { status: 'signed', batch_seq: 7 } }, expected),
            ['hub 0 does not hold the batch', 'hub 1 holds status=signed, expected anchored'])
    })
})

describe('row-root roll: the seeded price rows', function () {
    const build = (stage) => prices.buildPriceRows({ stage, rows: 500, referenceBlock: 900, blockTime: 1700000000 })

    it('builds unique unsigned batch-proofed rows whose rounds sit inside their own proof', function () {
        const rows = build(1)
        assert.strictEqual(new Set(rows.map((r) => r.round_number + '|' + r.coin_pair)).size, 500)
        for (const row of rows) {
            const proof = JSON.parse(row.consensus_proof)
            assert.deepStrictEqual([proof.batch.first_round, proof.batch.last_round, proof.sigs], [row.round_number, row.round_number, []])
            assert.ok(row.coin_pair.length <= 20, row.coin_pair + ' exceeds the column')
            assert.ok(row.batch_block_time > 0)
        }
        const first = new Set(rows.map((r) => r.coin_pair))
        assert.ok(build(2).every((r) => !first.has(r.coin_pair)), 'a second stage reuses a pair of the first')
    })

    it('binds one value per column in every insert, and stamps only the unsigned venue seeds', function () {
        const statements = prices.insertStatements('hubdb', build(1), 150)
        assert.deepStrictEqual(statements.map((s) => s.params.length / prices.COLUMNS.length), [150, 150, 150, 50])
        for (const s of statements) assert.strictEqual(s.sql.split('?').length - 1, s.params.length)
        const settle = prices.settleSeededPricesStatement('hubdb', 12)
        assert.deepStrictEqual(settle.params, [12, '[]'])
        assert.match(settle.sql, /WHERE consensus_proof = \? AND batch_seq IS NULL$/)
    })
})

describe('row-root roll: the frame probe', function () {
    it('accepts only a pair where the sign request fits and the FINALIZED does not', function () {
        assert.strictEqual(frameProblem({ signRequestBytes: 8464, finalizedBytes: 114830 }, config.PAYLOAD_LIMIT), null)
        assert.match(frameProblem({ signRequestBytes: 8464, finalizedBytes: 1079 }, config.PAYLOAD_LIMIT), /nothing would be dropped/)
        assert.match(frameProblem({ signRequestBytes: 65536, finalizedBytes: 114830 }, config.PAYLOAD_LIMIT), /before it anchors/)
    })

    it('measures both frames through the hub tree itself, and reports a tree it cannot load', function () {
        this.timeout(60000)
        const rows = prices.buildPriceRows({ stage: 1, rows: 40, referenceBlock: 900, blockTime: 1700000000 })
        const frames = measureFrames({ hubRoot: BUILD_HUB, rows })
        assert.ok(frames.rows >= 40 && frames.signRequestBytes > 0 && frames.finalizedBytes > 0, JSON.stringify(frames))
        assert.throws(() => measureFrames({ hubRoot: '/nonexistent/hub', rows }), /could not measure the root frames of \/nonexistent\/hub/)
    })
})

describe('row-root roll: the two hub trees', function () {
    let dir
    function tree (name, marker) {
        const src = path.join(dir, name, 'xchain-hub', 'src')
        fs.mkdirSync(path.join(src, 'peers', 'gossip'), { recursive: true })
        fs.writeFileSync(path.join(src, 'api.js'), '')
        fs.writeFileSync(path.join(src, 'peers', 'gossip', 'upkeep.js'), marker ? 'anchor_root_protocol: 1' : '')
        return path.join(dir, name)
    }

    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-root-trees-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    it('takes the build root when no new tree is named, and refuses every pair that would prove nothing', function () {
        const oldRoot = tree('old', false)
        const newRoot = tree('new', true)
        assert.deepStrictEqual(config.resolveTrees({ ROOT_ROLL_OLD_HUB_ROOT: oldRoot, ROOT_ROLL_NEW_HUB_ROOT: '' }, newRoot), { oldRoot, newRoot })
        assert.throws(() => config.resolveTrees({}, newRoot), /FAILED DRIVE.*ROOT_ROLL_OLD_HUB_ROOT/)
        assert.throws(() => config.resolveTrees({ ROOT_ROLL_OLD_HUB_ROOT: newRoot }, newRoot), /already carries/)
        assert.throws(() => config.resolveTrees({ ROOT_ROLL_OLD_HUB_ROOT: oldRoot }, oldRoot), /lacks the paged root protocol/)
        assert.throws(() => config.resolveTrees({ ROOT_ROLL_OLD_HUB_ROOT: path.join(dir, 'none') }, newRoot), /has no xchain-hub/)
    })
})
