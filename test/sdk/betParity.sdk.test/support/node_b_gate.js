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

function failureMessage({ dbName, host, port, reason }) {
    return `node B database ${dbName} at ${host}:${port} is not reachable: ${reason}. `
        + 'Check DATABASE_URL and BET_PARITY_DB_PORT, the database grant and provisioning, '
        + 'then re-run bin/bet-parity-node.sh up if needed. Unset BET_PARITY_DB_NAME to skip on purpose.'
}

async function gateNodeB(context, options) {
    const { dbName, host, port, ping, timeoutMs = 20000, log = console.log } = options;
    if (!dbName) {
        log('BET_PARITY_DB_NAME unset: no second indexer node provisioned.');
        log('Provision one with bin/bet-parity-node.sh up, then re-run.');
        context.skip();
        return false;
    }

    let timer;
    const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: `timed out after ${timeoutMs}ms` }), timeoutMs);
    });
    const attempted = Promise.resolve().then(ping).then(
        (reachable) => reachable ? { ok: true } : { ok: false, reason: 'ping returned false' },
        (error) => ({ ok: false, reason: error && error.message ? error.message : String(error) }),
    );
    let result;
    try {
        result = await Promise.race([attempted, timedOut]);
    } finally {
        clearTimeout(timer);
    }
    if (!result.ok) throw new Error(failureMessage({ dbName, host, port, reason: result.reason }));
    return true;
}

module.exports = { failureMessage, gateNodeB };
