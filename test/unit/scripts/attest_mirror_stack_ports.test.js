// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const DRIVER = path.join(ROOT, 'bin', 'attest-mirror-stack-driver.sh')
const ALLOWED_ALIASES = new Set([
    ['NODE_HOST_PORT', 'BTC_NODE_HOST_PORT'],
    ['TRACKER_HOST_PORT', 'BTC_TRACKER_HOST_PORT'],
    ['DECODER_HOST_PORT', 'BTC_DECODER_HOST_PORT'],
    ['ENCODER_HOST_PORT', 'BTC_ENCODER_HOST_PORT'],
    ['INDEXER_HOST_PORT', 'BTC_INDEXER_HOST_PORT'],
    ['MINER_HOST_PORT', 'BTC_MINER_HOST_PORT'],
    ['HUB_HOST_PORT', 'HUB_A_HOST_PORT'],
].map(names => names.sort().join('|')))

function collectPorts (text) {
    const start = text.indexOf('setup_hub_failover() {')
    assert.notStrictEqual(start, -1, 'setup_hub_failover is missing')
    const end = text.indexOf('\ncase "$phase" in', start)
    const body = text.slice(start, end === -1 ? text.length : end)
    const ports = Array.from(body.matchAll(/"([A-Z][A-Z0-9_]*)=\$\(\(base \+ (\d+)\)\)"/g),
        match => ({ name: match[1], offset: Number(match[2]) }))
    assert.ok(ports.length > 0, 'setup_hub_failover contains no base-offset port entries')
    return ports
}

function assertUniquePorts (text) {
    const byOffset = new Map()
    for (const port of collectPorts(text)) {
        const names = byOffset.get(port.offset) || []
        names.push(port.name)
        byOffset.set(port.offset, names)
    }
    for (const [offset, names] of byOffset) {
        if (names.length === 1 || (names.length === 2 && ALLOWED_ALIASES.has(names.slice().sort().join('|')))) continue
        throw new Error(`offset +${offset} is shared by ${names.join(' and ')}`)
    }
}

describe('attest-mirror hub-failover ports', function () {
    const driver = fs.readFileSync(DRIVER, 'utf8')

    it('uses unique offsets except for the seven explicit aliases', function () {
        assert.doesNotThrow(() => assertUniquePorts(driver))
    })

    it('gives the BTC control indexer an otherwise unused offset', function () {
        const ports = collectPorts(driver)
        const control = ports.find(port => port.name === 'BTC_CONTROL_INDEXER_HOST_PORT')
        assert.ok(control, 'BTC_CONTROL_INDEXER_HOST_PORT is missing')
        assert.deepStrictEqual(ports.filter(port => port.offset === control.offset), [control])
    })

    it('names both variables and the offset for the old base+7 collision', function () {
        const fixture = `setup_hub_failover() {
"EXPLORER_HTTP_HOST_PORT=$((base + 7))"
"BTC_CONTROL_INDEXER_HOST_PORT=$((base + 7))"
}`
        assert.throws(() => assertUniquePorts(fixture), error =>
            error.message.includes('EXPLORER_HTTP_HOST_PORT') &&
            error.message.includes('BTC_CONTROL_INDEXER_HOST_PORT') && error.message.includes('+7'))
    })

    it('rejects an unlisted name and BTC-prefixed name pair', function () {
        const fixture = `setup_hub_failover() {
"EXPLORER_HTTP_HOST_PORT=$((base + 7))"
"BTC_EXPLORER_HTTP_HOST_PORT=$((base + 7))"
}`
        assert.throws(() => assertUniquePorts(fixture), /EXPLORER_HTTP_HOST_PORT.*BTC_EXPLORER_HTTP_HOST_PORT/)
    })
})
