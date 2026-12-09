'use strict'

/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 **********************************************************************/

// The chain-only replay judges a batch against the attestation capability snapshot at
// its anchor. A keyless replay hub derives that row from its Bitcoin view on a timer,
// so the replay indexer must not start before every anchor the live hub holds is covered.

const DERIVE_LOOKBACK_BLOCKS = 144
const WAIT_TIMEOUT_MS = 10 * 60 * 1000
const WAIT_INTERVAL_MS = 2000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function blocksOf (rows) {
    return [...new Set((rows || []).map((r) => Number(r.snapshot_block)).filter(Number.isFinite))]
        .sort((a, b) => a - b)
}

/**
 * Split the live anchors into those a derivation pass can reach and those older than
 * its lookback window, measured from the newest live anchor.
 */
function planAnchors (liveRows, lookback) {
    const blocks = blocksOf(liveRows)
    if (blocks.length === 0) return { reachable: [], unreachable: [] }
    const floor = blocks[blocks.length - 1] - (lookback || DERIVE_LOOKBACK_BLOCKS) + 1
    return {
        reachable: blocks.filter((b) => b >= floor),
        unreachable: blocks.filter((b) => b < floor),
    }
}

/**
 * Wait until the replay hub holds an attestation snapshot at every anchor the live hub
 * holds. Throws at once for an anchor older than the derivation lookback, and on timeout
 * names the anchors still missing.
 */
async function waitForReplayAttestationSnapshots (deps) {
    const { readLive, readReplay } = deps
    const timeoutMs = deps.timeoutMs === undefined ? WAIT_TIMEOUT_MS : deps.timeoutMs
    const intervalMs = deps.intervalMs === undefined ? WAIT_INTERVAL_MS : deps.intervalMs
    const now = deps.now || Date.now
    const pause = deps.sleep || sleep
    const plan = planAnchors(await readLive(), deps.lookback)
    if (plan.unreachable.length > 0) {
        throw new Error('AT5 chain-only replay: live attestation anchor(s) ' + plan.unreachable.join(', ') +
            ' are older than the ' + (deps.lookback || DERIVE_LOOKBACK_BLOCKS) +
            '-block derivation lookback, so the keyless replay hub can never derive them')
    }
    const deadline = now() + timeoutMs
    let missing = plan.reachable
    for (;;) {
        const have = new Set(blocksOf(await readReplay()))
        missing = plan.reachable.filter((b) => !have.has(b))
        if (missing.length === 0) return plan.reachable
        if (now() >= deadline) break
        await pause(intervalMs)
    }
    throw new Error('AT5 chain-only replay: the keyless replay hub did not derive attestation snapshot(s) at anchor(s) ' +
        missing.join(', ') + ' within ' + timeoutMs + ' ms; the DOGE replay would judge its batches "insufficient signer stake"')
}

const SNAPSHOT_SQL = "SELECT DISTINCT snapshot_block FROM capability_snapshots WHERE capability = 'attestation'"

/** The venue hook: waits on the replay hub database against the live venue's hub. */
function snapshotWaitHook (liveVenue, queryDb, overrides) {
    return async (replayVenue) => {
        await waitForReplayAttestationSnapshots(Object.assign({
            readLive: () => queryDb(liveVenue, liveVenue.hubs[0].dbName, SNAPSHOT_SQL),
            readReplay: () => queryDb(replayVenue, replayVenue.hubs[0].dbName, SNAPSHOT_SQL),
        }, overrides))
    }
}

module.exports = {
    DERIVE_LOOKBACK_BLOCKS, planAnchors, waitForReplayAttestationSnapshots, snapshotWaitHook,
}
