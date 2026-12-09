'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

const REPLAY_ENV = 'AT5_CHAIN_ONLY_REPLAY'
const REQUIRE_ENV = 'AT5_REQUIRE_CHAIN_ONLY_REPLAY'

function enabled (value) {
    return value === '1'
}

function resolveAt5ChainOnlyReplay (env) {
    const source = env || {}
    const replay = enabled(source[REPLAY_ENV])
    const required = enabled(source[REQUIRE_ENV])
    if (required && !replay) {
        throw new Error(REQUIRE_ENV + '=1 requires ' + REPLAY_ENV + '=1; the chain-only AT5 leg ' +
            'must fail rather than report a skipped proof')
    }
    return { enabled: replay, required }
}

module.exports = { REPLAY_ENV, REQUIRE_ENV, resolveAt5ChainOnlyReplay }
