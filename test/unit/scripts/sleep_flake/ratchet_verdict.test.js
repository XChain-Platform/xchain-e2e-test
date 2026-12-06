'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const { ratchetVerdict } = require('../../../../bin/check-sleep-flake')

describe('sleep-flake exact-match ratchet', function () {
    it('fails above the baseline', function () {
        assert.deepStrictEqual(ratchetVerdict(28, 27), { relation: 'above', exitCode: 1 })
    })

    it('fails below the baseline', function () {
        assert.deepStrictEqual(ratchetVerdict(26, 27), { relation: 'below', exitCode: 1 })
    })

    it('passes only at the baseline', function () {
        assert.deepStrictEqual(ratchetVerdict(27, 27), { relation: 'at', exitCode: 0 })
        assert.deepStrictEqual(ratchetVerdict(0, 0), { relation: 'at', exitCode: 0 })
    })
})
