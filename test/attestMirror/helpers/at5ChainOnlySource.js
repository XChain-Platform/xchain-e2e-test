'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

// Where the chain-only replay gets its request ids, and which response providers
// the venue must stake for so it can land its own.

const FALLBACK_PROVIDER = 'http_get'

/**
 * Providers the venue declares at boot. The chain-only replay lands its own window
 * through the deterministic http_get fixture, so the roster has to clear that
 * provider's floor whatever the main drive uses.
 */
function venueProviders (responseProvider, chainOnlyEnabled) {
    const providers = [responseProvider]
    if (chainOnlyEnabled && responseProvider !== FALLBACK_PROVIDER) providers.push(FALLBACK_PROVIDER)
    return providers
}

/** True when the http_get fixture server has to be up for this run. */
function needsHttpFixture (responseProvider, chainOnlyEnabled) {
    return responseProvider === FALLBACK_PROVIDER || Boolean(chainOnlyEnabled)
}

/**
 * The ids the replay compares. The response-window case's ids are an optional
 * extra; without them the replay lands a window of its own, so a venue that
 * cannot serve the main provider still gets a verdict.
 */
async function resolveChainOnlyIds (ctx, landOwnWindow) {
    const carried = ctx && ctx.responseWindow && ctx.responseWindow.ids
    if (Array.isArray(carried) && carried.length > 0) return { source: 'response-window', ids: carried }
    const own = await landOwnWindow()
    const ids = own && own.ids
    if (!Array.isArray(ids) || ids.length === 0) {
        throw new Error('the chain-only replay landed its own ' + FALLBACK_PROVIDER + ' window but got no request ids')
    }
    return { source: FALLBACK_PROVIDER, ids }
}

module.exports = { FALLBACK_PROVIDER, venueProviders, needsHttpFixture, resolveChainOnlyIds }
