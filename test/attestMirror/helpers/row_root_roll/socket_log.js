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
 * Records what a hub logs about its peer sockets.
 *
 * A frame past a peer's payload limit ends the socket on both sides, and the two
 * sides read it differently: the SENDER receives close code 1009, the receiver
 * logs "Max payload size exceeded" for an inbound socket and then sees 1006. So a
 * 1009 in a hub's own log means that hub sent an oversize frame, which is what
 * lets the drill say which release sent it.
 ********************************************************************/

const TOO_BIG = 1009
const CLOSED = /(Inbound ws closed from|Peer disconnected:) (\S+) \(code=(\d+)/
const PAYLOAD_ERROR = /Inbound peer error:.*Max payload size exceeded/
const REFUSED_SEND = /P2P: refusing oversized outbound frame \((\d+) bytes/
const DROPPED = /P2P: dropping oversized inbound (\S+) frame \((\d+) bytes/

/** The socket event one log line carries, or null. */
function parseSocketLine (line) {
    let m = CLOSED.exec(line)
    if (m) return { kind: 'closed', side: m[1].startsWith('Inbound') ? 'inbound' : 'outbound', peer: m[2], code: Number(m[3]) }
    if (PAYLOAD_ERROR.test(line)) return { kind: 'payload_error' }
    m = REFUSED_SEND.exec(line)
    if (m) return { kind: 'refused_send', bytes: Number(m[1]) }
    m = DROPPED.exec(line)
    if (m) return { kind: 'dropped_inbound', type: m[1], bytes: Number(m[2]) }
    return null
}

/**
 * Keeps every socket event of one hub across its restarts; the venue's own log tail is
 * bounded and would lose them. Each output stream buffers its own unfinished line.
 */
function createSocketRecorder () {
    const events = []
    return {
        attach (proc) {
            if (!proc) throw new Error('no hub process to record')
            for (const stream of [proc.stdout, proc.stderr]) {
                if (!stream) continue
                let rest = ''
                stream.on('data', (chunk) => {
                    const lines = (rest + String(chunk)).split('\n')
                    rest = lines.pop()
                    for (const line of lines) {
                        const event = parseSocketLine(line)
                        if (event) events.push(event)
                    }
                })
            }
        },
        mark: () => events.length,
        since: (mark) => events.slice(mark || 0)
    }
}

/** The peers that dropped this hub because it sent them a frame past their limit. */
function peersThatRefusedUs (events) {
    return [...new Set(events.filter((e) => e.kind === 'closed' && e.code === TOO_BIG).map((e) => e.peer))].sort()
}

/** The evidence that a hub sent, or tried to send, a frame past the limit. */
function oversizeSends (events) {
    return events.filter((e) => e.kind === 'refused_send' || (e.kind === 'closed' && e.code === TOO_BIG))
}

const payloadErrors = (events) => events.filter((e) => e.kind === 'payload_error').length

module.exports = { parseSocketLine, createSocketRecorder, peersThatRefusedUs, oversizeSends, payloadErrors }
