'use strict'

/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 **********************************************************************
 * Measures the two frames a v1.0.10 root round puts on the wire, with the hub
 * tree's own functions, so the drill can show before it starts that the sign
 * request fits the lowered payload limit and the FINALIZED does not.
 *
 * Runs as a child process: loading a second hub tree into the drill process
 * would share its config and activation registries with the harness.
 ********************************************************************/

const path = require('path')
const { spawnSync } = require('child_process')

const NETWORK = 'regtest'
const SIG = 'a'.repeat(128)

function stubPublisher (Publisher, input, sent) {
    const publisher = Object.create(Publisher.prototype)
    const key = 'b'.repeat(64)
    const members = Array.from({ length: input.hubs }, (empty, i) => ({
        pubkey: i === 0 ? key : String(i).repeat(64).slice(0, 64), source: 'source' + i, amount: '1000'
    }))
    const cp = {
        chain: 'BTC', network: NETWORK, block_index: input.snapshotBlock, block_hash: 'c'.repeat(64),
        ledger_hash: 'd'.repeat(64), actions_hash: 'e'.repeat(64), contract_hash: 'f'.repeat(64),
        checkpoint_seq: 1, snapshot_block: input.snapshotBlock
    }
    return Object.assign(publisher, {
        network: NETWORK,
        db: null,
        identity: { getPubkeyHex: () => key, sign: () => SIG },
        peerManager: { broadcast: (type, data) => sent.push({ type, data }) },
        archiveFoldSubdeadlineMs: 1,
        roundTimeoutMs: 1,
        gatherArchiveRows: async () => ({
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: input.rows.map((row, i) => Object.assign({ id: i + 1 }, row)),
            tombstones: [], cappedOrTrimmed: false
        }),
        orderedBundleSections: () => [cp],
        cpFromRow: (row) => row,
        getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false,
        getNextBatchSeq: async () => 1000,
        ownArchiveSeqFloorUnknown: () => false,
        foldSeqSpentByOwnAddress: () => false,
        resolveArchiveRewardSources: async () => [],
        archiveEmptyAfterResolution: () => false,
        archiveSigningSet: async () => members,
        archiveSigningSetUnresolved: () => false,
        rootProtocolQuorumReady: () => true,
        reconcileRootBatchSeq: async () => false,
        resolveCapabilitySet: async () => members,
        claimArchiveWrapperSlot: async () => true,
        storeProposedRootArchive: async () => {},
        storeSignedRootArchive: async () => {},
        quorumVerified: () => false,
        finishFoldArchiveRound (round) { round.done = true; round.resolve(null) }
    })
}

// The bytes `broadcast` serializes: the signed envelope around the message data.
function envelopeBytes (message, sender) {
    return Buffer.byteLength(JSON.stringify({
        type: message.type,
        id: 'v1:' + sender + ':' + Date.now() + ':00000000-0000-0000-0000-000000000000',
        sender,
        timestamp: Date.now(),
        data: message.data,
        sig_pubkey: 'b'.repeat(64),
        sig: SIG
    }), 'utf8')
}

async function measure (input) {
    const Publisher = require(path.join(input.hubRoot, 'src', 'anchor', 'publisher.js'))
    const sent = []
    const publisher = stubPublisher(Publisher, input, sent)
    const section = await publisher.collectRootArchive([], NETWORK, {})
    if (!section) throw new Error('the hub tree built no root archive from the seeded rows')
    publisher.armRootArchiveRound(section, { network: NETWORK, snapshot_block: input.snapshotBlock })
    publisher.announceArchiveFinalized(section, '9'.repeat(64),
        publisher.archiveBackfillIds(section, 0, true, false))
    const bytes = (type) => {
        const message = sent.find((entry) => entry.type === type)
        if (!message) throw new Error('the hub tree sent no ' + type)
        return envelopeBytes(message, '127.0.0.1:65535')
    }
    return {
        rows: section.rowCount,
        bodyBytes: Buffer.byteLength(section.bodyJson, 'utf8'),
        signRequestBytes: bytes('XANCROOT_SIGN_REQ'),
        finalizedBytes: bytes('XANC_FINALIZED')
    }
}

/** Measure both frames of `rows` under the hub source at `hubRoot` (a tree with node_modules). */
function measureFrames (args) {
    const result = spawnSync(process.execPath, [__filename], {
        input: JSON.stringify(Object.assign({ hubs: 5, snapshotBlock: 1000 }, args)),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120000
    })
    const line = String(result.stdout || '').split('\n').find((text) => text.startsWith('FRAMES '))
    if (result.status !== 0 || !line) {
        throw new Error('could not measure the root frames of ' + args.hubRoot + ': ' +
            String(result.stderr || result.error || result.stdout).slice(-2000))
    }
    return JSON.parse(line.slice('FRAMES '.length))
}

/** The problem with a frame pair, or null when only the FINALIZED crosses the limit. */
function frameProblem (frames, limit) {
    if (frames.signRequestBytes >= limit) {
        return 'the sign request (' + frames.signRequestBytes + ' bytes) already crosses the ' + limit +
            ' byte limit, so the round would fail before it anchors'
    }
    if (frames.finalizedBytes <= limit) {
        return 'the FINALIZED (' + frames.finalizedBytes + ' bytes) fits the ' + limit +
            ' byte limit, so nothing would be dropped'
    }
    return null
}

async function readInput () {
    const parts = []
    for await (const part of process.stdin) parts.push(part)
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

if (require.main === module) {
    readInput().then(measure).then((frames) => {
        process.stdout.write('FRAMES ' + JSON.stringify(frames) + '\n', () => process.exit(0))
    }, (error) => {
        process.stderr.write(String(error && error.stack) + '\n', () => process.exit(1))
    })
}

module.exports = { measureFrames, frameProblem }
