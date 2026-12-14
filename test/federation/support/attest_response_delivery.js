'use strict'

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

const requireRow = require('../../helpers/requireRow')
const {
    waitForHubResponseRows,
    mirrorResponseToIndexer,
    mineUntilRowBindable
} = require('./attest_response_mirror_delivery')

// Blocks mined past the request so every hub clears its confirmation depth before it fetches.
const CONFIRMATION_BLOCKS = 6
// Blocks mined after delivery: they bind the on-chain response, or carry the indexer past
// the mirrored row's effective time.
const BIND_BLOCKS = 2
// The least a response wait is given once the mining that precedes it has used the budget.
const MIN_BIND_WAIT_MS = 15_000

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

// Name the route a request's response takes ('chain' v7, 'mirror' table, 'legacy' v1), asked
// of the hubs' own response_mirror_era.js so the drill cannot disagree with them. A hub that
// predates the chain-response gate has no isChainEraRequest and never answers 'chain'.
function responseDeliveryEra(eraModule, network, requestBlock) {
    // Number(null) and Number('') are 0, a real height, so an absent block is refused first.
    const block = (requestBlock === null || requestBlock === undefined || requestBlock === '')
        ? NaN : Number(requestBlock)
    if (!Number.isSafeInteger(block) || block < 0)
        throw new Error('responseDeliveryEra: request block must be a non-negative integer, got ' +
            JSON.stringify(requestBlock))
    if (typeof eraModule.isChainEraRequest === 'function' && eraModule.isChainEraRequest(network, block))
        return 'chain'
    return eraModule.isMirrorEraRequest(network, block) ? 'mirror' : 'legacy'
}

// The ATTEST wire version an on-chain era publishes; the mirror era publishes none.
function expectedWireVersion(era) {
    if (era === 'chain') return 7
    if (era === 'legacy') return 1
    return null
}

// Record each wire the hubs' publisher hook sends; only the leader or a failover follower calls
// it. `send(wire, onBroadcast)` reports the txid once the transaction is on the network, so a
// confirmation wait that throws afterwards still leaves the bound transaction recorded.
function recordingBroadcastHook(send) {
    const broadcasts = []
    async function hook(wire) {
        let entry = null
        const onBroadcast = (txid) => {
            entry = { wire: String(wire), txid }
            broadcasts.push(entry)
        }
        const txid = await send(wire, onBroadcast)
        if (entry) entry.txid = txid
        else broadcasts.push({ wire: String(wire), txid })
        return { txid }
    }
    return { hook, broadcasts }
}

// An ATTEST v1 or v7 response wire split the way the indexer reads it: v7 carries the
// signed effective time and admission map between meta and the signature count.
function parseResponseWire(wire) {
    const parts = String(wire).split('|')
    if (parts[0] !== 'ATTEST' || (parts[1] !== '1' && parts[1] !== '7'))
        throw new Error('parseResponseWire: not an ATTEST v1 or v7 response: ' + String(wire).slice(0, 24))
    const parsed = {
        version: Number(parts[1]),
        requestId: parts[2],
        providerId: parts[3],
        body: Buffer.from(parts[4], 'base64').toString('utf8'),
        status: parts[5],
        meta: parts[6]
    }
    let at = 7
    if (parsed.version === 7) {
        parsed.effectiveTime = parts[7]
        parsed.admitBlocks = parts[8]
        at = 9
    }
    const count = Number(parts[at])
    if (!Number.isInteger(count) || count < 1 || parts.length !== at + 1 + 2 * count)
        throw new Error('parseResponseWire: signature count ' + parts[at] + ' does not match ' +
            (parts.length - at - 1) + ' trailing fields')
    parsed.signatures = []
    for (let k = 0; k < count; k++)
        parsed.signatures.push({ pubkey: parts[at + 1 + 2 * k], sig: parts[at + 2 + 2 * k] })
    return parsed
}

// A v7 wire must carry a canonical effective time and a non-empty admission map, checked on
// the broadcast itself so the drill does not lean only on the indexer's valid verdict.
function assertChainWireAdmission(wire) {
    if (!/^(0|[1-9][0-9]*)$/.test(String(wire.effectiveTime)))
        throw new Error('ATTEST v7 effective time is not a canonical integer: ' +
            JSON.stringify(wire.effectiveTime))
    const entries = typeof wire.admitBlocks === 'string' && wire.admitBlocks !== ''
        ? wire.admitBlocks.split(',') : []
    if (entries.length === 0)
        throw new Error('ATTEST v7 carries an empty admission map')
    for (const entry of entries)
        if (!/^[A-Z0-9]{1,10}:(0|[1-9][0-9]*)$/.test(entry))
            throw new Error('ATTEST v7 admission map entry is not COIN:height: ' + JSON.stringify(entry))
    return wire
}

// The first recorded broadcast answering `requestId`, or null.
function broadcastFor(broadcasts, requestId) {
    return broadcasts.find((entry) => entry.wire.split('|')[2] === requestId) || null
}

// Wait until the recorder holds this request's response broadcast. A timeout names the
// missing send, so a leader that never broadcast reads apart from an indexer that never bound.
async function waitForResponseBroadcast(options) {
    const requestId = String(options.requestId || '').toLowerCase()
    const timeoutMs = options.timeoutMs || 180000
    const pollMs = options.pollMs || 1000
    const now = options.now || Date.now
    const sleep = options.sleep || delay
    const broadcasts = options.recorder.broadcasts
    const deadline = now() + timeoutMs

    do {
        const sent = broadcastFor(broadcasts, requestId)
        if (sent) return sent
        if (now() >= deadline) break
        await sleep(pollMs)
    } while (now() < deadline)

    throw new Error('timed out waiting for the response broadcast for request ' + requestId +
        ' (' + broadcasts.length + ' broadcast(s) recorded)')
}

// The mirror route: every hub holds the finalized row and one copy enters the indexer at the
// table seam hub_db_sync owns in production.
async function deliverThroughMirror(options, timeoutMs) {
    const hubRows = await waitForHubResponseRows({
        hubs: options.hubs,
        requestId: options.requestId,
        network: options.network,
        timeoutMs,
        pollMs: options.pollMs,
        now: options.now,
        sleep: options.sleep
    })
    await mirrorResponseToIndexer(options.indexerDatabase, hubRows[0])
    return { era: 'mirror', hubRows }
}

// The on-chain route: the leader's publisher broadcasts the signed wire and the next blocks
// bind it. No hub holds a mirror row for such a request, so none is waited on.
async function deliverOnChain(options, timeoutMs) {
    const sent = await waitForResponseBroadcast({
        recorder: options.recorder,
        requestId: options.requestId,
        timeoutMs,
        pollMs: options.pollMs,
        now: options.now,
        sleep: options.sleep
    })
    return { era: options.era, sent, wire: parseResponseWire(sent.wire) }
}

// Drive a pending request's finalized response to the indexer by the route its era names,
// then wait for the valid ok response row the callback hangs off.
async function deliverResponse(options) {
    const timeoutMs = options.timeoutMs || 180000
    if (['chain', 'mirror', 'legacy'].indexOf(options.era) === -1)
        throw new Error('deliverResponse: unknown era ' + JSON.stringify(options.era))
    // A drill that already mined past the confirmation depth while it watched the round passes
    // 0 here, so the extra blocks cannot carry the request toward its deadline.
    const confirmationBlocks = options.confirmationBlocks === undefined
        ? CONFIRMATION_BLOCKS : options.confirmationBlocks
    if (confirmationBlocks > 0) await options.mine(confirmationBlocks)
    const delivered = options.era === 'mirror'
        ? await deliverThroughMirror(options, timeoutMs)
        : await deliverOnChain(options, timeoutMs)
    const now = options.now || Date.now
    const bindStartedAt = now()
    if (options.era === 'mirror') {
        // The indexer binds a mirrored row at the first block whose block_time is at or past
        // its effective_time, and nothing mines during the wait below, so a fixed block count
        // can leave the row one second out of reach. Mine until the tip reaches it.
        await mineUntilRowBindable({
            indexerDatabase: options.indexerDatabase,
            effectiveTime: delivered.hubRows[0].effective_time,
            minBlocks: BIND_BLOCKS,
            timeoutMs,
            mineBlocks: options.mine,
            pollMs: options.pollMs,
            now: options.now,
            sleep: options.sleep
        })
    } else {
        await options.mine(BIND_BLOCKS)
    }
    // Mining and the wait share one budget, so a slow bind cannot double the leg's allowance.
    const waitMs = options.era === 'mirror'
        ? Math.max(timeoutMs - (now() - bindStartedAt), MIN_BIND_WAIT_MS)
        : timeoutMs
    // The era is named in the failure because a hub and an indexer that read different
    // chain-response heights deliver by one route and wait on the other.
    delivered.response = requireRow(await options.indexerDatabase.waitForAttestationResponse({
        requestId: options.requestId,
        responseStatus: 'ok',
        status: 'valid'
    }, waitMs), 'the ' + options.era + '-era ok response for request ' + options.requestId)
    return delivered
}

// Deliver the response to a pending request row by the route the hubs' own predicate names
// for its block, so a drill states no era and cannot disagree with the hubs.
async function deliverRequestResponse(options) {
    const era = responseDeliveryEra(options.eraModule, options.network, options.request.block_index)
    console.log('        response delivery era for request block ' + options.request.block_index + ': ' + era)
    return deliverResponse(Object.assign({}, options, { era, requestId: options.request.request_id }))
}

// Record every status the hubs' consensus finalizes. A retryable round (provider_error,
// no_quorum) is neither published on chain nor mirrored in the mirror and chain eras, so this
// in-process listener is the only place such a round can be observed.
function recordFinalizedStatuses(hubs) {
    const seen = []
    const detach = hubs.map((hub, index) => {
        const listener = (event) => seen.push({
            hub: index,
            requestId: String(event.requestId).toLowerCase(),
            status: String(event.status || 'ok')
        })
        hub.attestationConsensus.on('request:finalized', listener)
        return () => hub.attestationConsensus.removeListener('request:finalized', listener)
    })
    function count(requestId, status) {
        const rid = String(requestId).toLowerCase()
        return seen.filter((entry) => entry.requestId === rid && entry.status === status).length
    }
    // The most times any one hub finalized this status for the request. The consensus throttles a
    // retryable status to one finalization per request on each hub, so more than one is a leak.
    function maxPerHub(requestId, status) {
        const rid = String(requestId).toLowerCase()
        const perHub = new Map()
        for (const entry of seen)
            if (entry.requestId === rid && entry.status === status)
                perHub.set(entry.hub, (perHub.get(entry.hub) || 0) + 1)
        return Math.max(0, ...perHub.values())
    }
    async function waitFor(options) {
        const timeoutMs = options.timeoutMs || 180000
        const pollMs = options.pollMs || 1000
        const now = options.now || Date.now
        const sleep = options.sleep || delay
        const deadline = now() + timeoutMs
        do {
            const found = count(options.requestId, options.status)
            if (found) return found
            if (now() >= deadline) break
            await sleep(pollMs)
        } while (now() < deadline)
        throw new Error('no hub finalized a ' + options.status + ' round for request ' +
            String(options.requestId).toLowerCase() + ' (saw ' +
            (seen.map((entry) => entry.status).join(',') || 'none') + ')')
    }
    return { seen, count, maxPerHub, waitFor, stop: () => detach.forEach((off) => off()) }
}

module.exports = {
    CONFIRMATION_BLOCKS,
    BIND_BLOCKS,
    responseDeliveryEra,
    expectedWireVersion,
    recordingBroadcastHook,
    parseResponseWire,
    assertChainWireAdmission,
    waitForResponseBroadcast,
    deliverResponse,
    deliverRequestResponse,
    recordFinalizedStatuses
}
