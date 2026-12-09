'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

function hubDbSyncEnv (enabled) {
    return enabled === false ? 'false' : 'true'
}

function indexerHubDbPlan (hubDbName, mirrorDbName, chainOnly) {
    if (!chainOnly) {
        return { mirrorDbName, hubDbSyncEnabled: true, ownsMirrorDb: true }
    }
    return { mirrorDbName: hubDbName, hubDbSyncEnabled: false, ownsMirrorDb: false }
}

function resolveChainOnlyIndexers (indexes, indexerCount) {
    const out = new Set()
    if (indexes === undefined || indexes === null) return out
    if (!Array.isArray(indexes)) {
        throw new Error('attestMirrorVenue: chainOnlyIndexers must be an array of indexer numbers')
    }
    for (const raw of indexes) {
        const index = Number(raw)
        if (!Number.isInteger(index) || index < 0 || index >= Number(indexerCount)) {
            throw new Error('attestMirrorVenue: chainOnlyIndexers names indexer ' + raw +
                ', but the venue has ' + indexerCount + ' indexers')
        }
        out.add(index)
    }
    return out
}

module.exports = { hubDbSyncEnv, indexerHubDbPlan, resolveChainOnlyIndexers }
