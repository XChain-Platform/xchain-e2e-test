'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

const assert = require('assert')

const fs = require('fs')
const {
    hubDbSyncEnv, indexerHubDbPlan, resolveChainOnlyIndexers,
} = require('../../helpers/attest_mirror_venue/chain_only')
const {
    resolveAt5ChainOnlyReplay, unavailableVenueOutcome,
} = require('../../attestMirror/helpers/at5ChainOnlyReplay')

describe('attestMirrorVenue: chain-only indexers', function () {
    it('keeps mirror sync enabled by default and disables it only when requested', function () {
        assert.strictEqual(hubDbSyncEnv(), 'true')
        assert.strictEqual(hubDbSyncEnv(true), 'true')
        assert.strictEqual(hubDbSyncEnv(false), 'false')
    })

    it('points a chain-only indexer at its hub database instead of a replica database', function () {
        assert.deepStrictEqual(indexerHubDbPlan('Hub0', 'Mirror0', false), {
            mirrorDbName: 'Mirror0', hubDbSyncEnabled: true, ownsMirrorDb: true,
        })
        assert.deepStrictEqual(indexerHubDbPlan('Hub0', 'Mirror0', true), {
            mirrorDbName: 'Hub0', hubDbSyncEnabled: false, ownsMirrorDb: false,
        })
    })

    it('defaults every venue indexer to mirrored and validates explicit chain-only indexes', function () {
        assert.deepStrictEqual(Array.from(resolveChainOnlyIndexers(undefined, 2)), [])
        assert.deepStrictEqual(Array.from(resolveChainOnlyIndexers([1], 2)), [1])
        assert.throws(
            () => resolveChainOnlyIndexers([2], 2),
            /chainOnlyIndexers names indexer 2/)
    })

    it('wires the pure plan through the venue constructor and indexer spawn', function () {
        const source = fs.readFileSync(require.resolve('../../helpers/attestMirrorVenue'), 'utf8')
        assert.match(source, /resolveChainOnlyIndexers\(opts\.chainOnlyIndexers, this\.indexerCount\)/)
        assert.match(source,
            /indexerHubDbPlan\(\s*hub\.dbName, mirrorDbName, this\.chainOnlyIndexers\.has\(i\)\)/)
        assert.match(source, /hubDbSyncEnabled: ix\.hubDbSyncEnabled/)
    })
})

describe('AT5 chain-only replay option', function () {
    it('fails an unavailable venue when the replay is required and skips it otherwise', function () {
        assert.strictEqual(unavailableVenueOutcome({ enabled: true, required: false }, 'x'), 'skip')
        assert.strictEqual(unavailableVenueOutcome({ enabled: false, required: false }, 'x'), 'skip')
        assert.throws(
            () => unavailableVenueOutcome({ enabled: true, required: true }, 'the DOGE regtest rail is unreachable'),
            /AT5_REQUIRE_CHAIN_ONLY_REPLAY=1 and the DOGE regtest rail is unreachable/)
    })

    it('routes both before-hook skips through that outcome', function () {
        const source = fs.readFileSync(require.resolve('../../attestMirror/at5_batch_replay.test.js'), 'utf8')
        assert.match(source, /unavailableVenueOutcome\(CHAIN_ONLY_REPLAY, why\)\n\s*\/\/[^\n]*\n\s*return mocha\.skip\(\)/)
        assert.strictEqual(source.match(/skipUnlessRequired\(mocha, '/g).length, 2)
    })

    it('is off by default and is explicit when enabled', function () {
        assert.deepStrictEqual(resolveAt5ChainOnlyReplay({}), { enabled: false, required: false })
        assert.deepStrictEqual(resolveAt5ChainOnlyReplay({ AT5_CHAIN_ONLY_REPLAY: '1' }),
            { enabled: true, required: false })
    })

    it('fails instead of skipping when the lane requires an absent replay option', function () {
        assert.throws(
            () => resolveAt5ChainOnlyReplay({ AT5_REQUIRE_CHAIN_ONLY_REPLAY: '1' }),
            /requires AT5_CHAIN_ONLY_REPLAY=1/)
        assert.deepStrictEqual(resolveAt5ChainOnlyReplay({
            AT5_CHAIN_ONLY_REPLAY: '1', AT5_REQUIRE_CHAIN_ONLY_REPLAY: '1',
        }), { enabled: true, required: true })
    })

    it('registers the real replay case when the option is enabled', function () {
        const source = fs.readFileSync(require.resolve('../../attestMirror/at5_batch_replay.test'), 'utf8')
        assert.doesNotMatch(source, /function skipChainOnly/)
        assert.match(source, /CHAIN_ONLY_REPLAY\.enabled \? it : it\.skip/)
        assert.match(source, /runChainOnlyReplayCase\(ctx\)/)
    })
})
