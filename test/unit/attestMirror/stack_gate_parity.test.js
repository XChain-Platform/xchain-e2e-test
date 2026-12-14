'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The venue spawns its hubs and indexers with the ATTEST chain-response gate at the
// mirror-era height, and the standing attest-mirror stack the venue follows commits that
// same gate when it first boots. An indexer that finds the committed height moved at boot
// refuses to start, which fails every leg that boots the venue. This pins the venue's
// value and checks it against the standing stack's compose in the sibling xchain-node
// checkout, so changing either one alone fails here. The same literal is pinned on the
// xchain-node side, so a single-repo checkout still catches a one-sided edit.

const assert = require('assert')
const fs     = require('fs')
const path   = require('path')

const VENUE_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'helpers', 'attestMirrorVenue.js'), 'utf8')
// Read as text so the pin holds without loading the venue's whole sibling import tree.
function venueConst (name) {
    const found = new RegExp('^const ' + name + " = '([A-Za-z0-9_]+)'", 'm').exec(VENUE_SOURCE)
    assert.ok(found, 'attestMirrorVenue.js no longer declares ' + name)
    return found[1]
}
const CHAIN_RESPONSE_ENV = venueConst('CHAIN_RESPONSE_ENV')
const MIRROR_ERA_CHAIN_RESPONSE_HEIGHT = venueConst('MIRROR_ERA_CHAIN_RESPONSE_HEIGHT')

const REPO_ROOT = path.join(__dirname, '..', '..', '..')
const NODE_DIR  = process.env.XCHAIN_NODE_DIR || path.join(REPO_ROOT, '..', 'xchain-node')
const COMPOSE   = path.join(NODE_DIR, '.github', 'attest-mirror', 'compose.yml')
const STRICT    = process.env.XCHAIN_REQUIRE_SIBLINGS === '1'

function assertComposeGate (text) {
    const wanted = '      ' + CHAIN_RESPONSE_ENV + ': "${' + CHAIN_RESPONSE_ENV + ':-' +
        MIRROR_ERA_CHAIN_RESPONSE_HEIGHT + '}"'
    const lines = text.split('\n').filter(l => l.includes(CHAIN_RESPONSE_ENV))
    assert.strictEqual(lines.length, 4,
        'hub plus the BTC, LTC and DOGE indexers must each set the gate, found ' + lines.length)
    for (const line of lines) assert.strictEqual(line, wanted)
}

describe('attest-mirror venue gate against the standing stack', function () {
    it('commits the ATTEST chain-response gate at a height no regtest chain reaches', function () {
        assert.strictEqual(CHAIN_RESPONSE_ENV, 'XC_ATTEST_CHAIN_RESPONSE_REGTEST_ACTIVATION')
        assert.strictEqual(MIRROR_ERA_CHAIN_RESPONSE_HEIGHT, '9999999999')
    })

    it('is the default the xchain-node attest-mirror compose gives every gated service', function () {
        if (!fs.existsSync(COMPOSE)) {
            assert.ok(!STRICT, 'xchain-node compose is required but not found at ' + COMPOSE)
            this.skip()
            return
        }
        assertComposeGate(fs.readFileSync(COMPOSE, 'utf8'))
    })

    describe('the check itself', function () {
        const line = '      ' + CHAIN_RESPONSE_ENV + ': "${' + CHAIN_RESPONSE_ENV + ':-' + MIRROR_ERA_CHAIN_RESPONSE_HEIGHT + '}"'
        const good = ['hub', 'indexer', 'ltc-indexer', 'doge-indexer'].map(s => '  ' + s + ':\n' + line).join('\n')

        it('accepts the four-service shape', function () {
            assert.doesNotThrow(() => assertComposeGate(good))
        })

        it('rejects a default that moved off the venue height', function () {
            assert.throws(() => assertComposeGate(good.replace(':-9999999999}', ':-0}')))
        })

        it('rejects a compose that sets no gate, which is the standing stack committing it at 0', function () {
            assert.throws(() => assertComposeGate(good.split('\n').filter(l => !l.includes(CHAIN_RESPONSE_ENV)).join('\n')))
        })

        it('rejects a service left without the gate', function () {
            const lines = good.split('\n')
            lines.splice(lines.lastIndexOf(line), 1)
            assert.throws(() => assertComposeGate(lines.join('\n')))
        })
    })
})
