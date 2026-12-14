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

const path = require('path')
const { HubFailoverProcessDriver, parseArgs } = require('./lib/hubFailoverProcessDriver')
const { optionsFromEnv, runHubFailoverDrill } = require('./lib/hubFailoverDrill')
const { skipWithoutDocker } = require('./lib/hubFailoverDockerGuard')

describe('two-hub indexer failover drill', function () {
    this.timeout(0)

    it('moves all indexers, observes caught_up recovery, fans out the report, and preserves BTC parity', async function () {
        skipWithoutDocker(this, process.env)
        const customCommand = process.env.XCHAIN_HUB_FAILOVER_DRIVER
        const command = customCommand || process.execPath
        const args = customCommand
            ? parseArgs(process.env.XCHAIN_HUB_FAILOVER_DRIVER_ARGS)
            : [path.resolve(__dirname, '../../bin/hub-failover-stack-driver.js')]
        const driver = new HubFailoverProcessDriver(command,
            args, {
                cwd: path.resolve(__dirname, '../..'),
                env: process.env,
                timeoutMs: Number(process.env.XCHAIN_HUB_FAILOVER_DRIVER_TIMEOUT_MS) || 180000,
            })
        const evidence = await runHubFailoverDrill(driver, optionsFromEnv(process.env))
        console.log('HUB_FAILOVER_EVIDENCE ' + JSON.stringify(evidence))
    })
})
