'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { mochaFiles, writeRailRunRecord } = require('../../../../bin/rail_leg/rail_run_record')
const { railRecordFiles } = require('../../../../bin/rail_leg_drive')

const STARTED = new Date('2026-12-02T08:00:00.000Z')
const FINISHED = new Date('2026-12-02T08:01:02.000Z')

function tempDir () {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'rail-run-record-'))
}

function options (dir, overrides = {}) {
    return {
        repoRoot: dir,
        outputDir: path.join(dir, 'verdicts'),
        runner: 'bin/rail_leg_drive.js',
        venue: 'regtest',
        coin: 'bitcoin',
        startedAt: STARTED,
        finishedAt: FINISHED,
        siblingRepos: [],
        gitHead: () => '0123456789abcdef',
        files: [{
            file: 'test/integration/bridge_rail_token.test.js',
            passed: 1,
            failed: 0,
            pending: 0,
            titles: [{ title: 'token AT1: lands', state: 'passed' }],
        }],
        env: {},
        ...overrides,
    }
}

describe('rail run record', function () {
    it('writes the contract shape to a compact UTC-dated file', function () {
        const dir = tempDir()
        const output = writeRailRunRecord(options(dir))
        const record = JSON.parse(fs.readFileSync(output, 'utf8'))

        assert.strictEqual(path.basename(output), 'rail_leg_drive-20261202T080102Z.json')
        assert.deepStrictEqual(record, {
            schema: 1,
            kind: 'rail-run',
            startedAt: '2026-12-02T08:00:00.000Z',
            finishedAt: '2026-12-02T08:01:02.000Z',
            runner: 'bin/rail_leg_drive.js',
            venue: 'regtest',
            coin: 'BTC',
            commits: { 'xchain-e2e-test': '0123456789abcdef' },
            armedMapFingerprint: null,
            files: [{
                file: 'test/integration/bridge_rail_token.test.js',
                passed: 1,
                failed: 0,
                pending: 0,
                titles: [{ title: 'token AT1: lands', state: 'passed' }],
            }],
        })
    })

    it('still writes a failed run', function () {
        const dir = tempDir()
        const output = writeRailRunRecord(options(dir, {
            files: [{ file: 'test/integration/red.test.js', passed: 0, failed: 1,
                pending: 0, titles: [{ title: 'red case', state: 'failed' }] }],
        }))

        assert.ok(output)
        assert.strictEqual(JSON.parse(fs.readFileSync(output, 'utf8')).files[0].failed, 1)
    })

    it('writes nothing when RAIL_RUN_RECORD is zero', function () {
        const dir = tempDir()
        const outputDir = path.join(dir, 'verdicts')
        const output = writeRailRunRecord(options(dir, {
            outputDir,
            env: { RAIL_RUN_RECORD: '0' },
        }))

        assert.strictEqual(output, null)
        assert.strictEqual(fs.existsSync(outputDir), false)
    })

    it('warns once and does not throw when writing fails', function () {
        const dir = tempDir()
        const warnings = []
        let output
        assert.doesNotThrow(() => {
            output = writeRailRunRecord(options(dir, {
                io: {
                    mkdirSync: () => {},
                    writeFileSync: () => { throw new Error('disk is read-only') },
                },
                warn: message => warnings.push(message),
            }))
        })

        assert.strictEqual(output, null)
        assert.strictEqual(warnings.length, 1)
        assert.match(warnings[0], /disk is read-only/)
    })

    it('keeps JSON-reported titles and journal-backed pending counts', function () {
        const dir = tempDir()
        const jsonFile = path.join(dir, 'test', 'example.test.js')
        assert.deepStrictEqual(mochaFiles({
            passes: [{ file: jsonFile, fullTitle: 'example passes' }],
            failures: [{ file: jsonFile, fullTitle: 'example fails' }],
            pending: [{ file: jsonFile, fullTitle: 'example waits' }],
        }, { repoRoot: dir }), [{
            file: 'test/example.test.js',
            passed: 1,
            failed: 1,
            pending: 1,
            titles: [
                { title: 'example passes', state: 'passed' },
                { title: 'example fails', state: 'failed' },
                { title: 'example waits', state: 'pending' },
            ],
        }])

        const journalPath = path.join(dir, 'case-journal.jsonl')
        fs.writeFileSync(journalPath, [
            JSON.stringify({ title: 'passes', state: 'passed' }),
            JSON.stringify({ title: 'waits', state: 'pending' }),
        ].join('\n') + '\n')
        assert.deepStrictEqual(railRecordFiles({
            reportPath: null,
            journalPath,
            minPassed: 1,
            recordFile: 'test/integration/bridge_rail_policy.test.js',
        }), [{
            file: 'test/integration/bridge_rail_policy.test.js',
            passed: 1,
            failed: 0,
            pending: 1,
            titles: [],
        }])
    })
})
