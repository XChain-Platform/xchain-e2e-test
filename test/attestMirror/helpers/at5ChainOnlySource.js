'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

// Where the chain-only replay gets its request ids, and which response providers
// the venue must stake for so it can land its own.

const FALLBACK_PROVIDER = 'http_get'

// Declare the boot providers (http_get is added so the replay's own window clears its floor).
function venueProviders (responseProvider, chainOnlyEnabled) {
    const providers = [responseProvider]
    if (chainOnlyEnabled && responseProvider !== FALLBACK_PROVIDER) providers.push(FALLBACK_PROVIDER)
    return providers
}

/** True when the http_get fixture server has to be up for this run. */
function needsHttpFixture (responseProvider, chainOnlyEnabled) {
    return responseProvider === FALLBACK_PROVIDER || Boolean(chainOnlyEnabled)
}

// Pick the ids to compare, preferring the response-window case's and else landing an own window.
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
