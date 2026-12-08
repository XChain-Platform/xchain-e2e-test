/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * The files of the hub's reference DOGE signer, laid out the way an operator
 * installs them: the module in its own directory with its own node_modules,
 * symlinked to the checkouts this host already has.
 *
 ********************************************************************/

'use strict';

const fs   = require('fs');
const path = require('path');
const { resolveHubFile } = require('../multiValidatorHubHelper');

// Current hub layout first; a hub tree from before the move keeps it at the root.
const EXAMPLE_PATHS = ['docs/examples/doge-signer.example.js', 'examples/doge-signer.example.js'];

// Package name the signer requires, against the checkout that provides it.
const SIGNER_LINKS = {
    'xchain-sdk':              'xchain-sdk',
    '@dankest-llc/xchain-sdk': 'xchain-sdk',
    'dotenv':                  'dotenv'
};

function resolveSignerExample(){
    let failure;
    for (const rel of EXAMPLE_PATHS) {
        try { return resolveHubFile(rel); }
        catch (e) { failure = e; }
    }
    throw failure;
}

// The signer refuses to load without these. Generous, since only regtest coin is spent,
// and written to its own .env so a value already in the environment still wins.
const FEE_CEILINGS = 'DOGE_MAX_PUBLISH_FEE_SATS=10000000000\nDOGE_MAX_PHASE_FUNDING_SATS=10000000000\n';

// The installed package when there is one, else the monorepo sibling.
function resolveSignerDep(dep){
    try { return path.dirname(require.resolve(dep + '/package.json')); }
    catch (e) {
        const target = path.resolve(__dirname, '../../../..', dep);
        if (!fs.existsSync(target)) throw new Error('cannot resolve ' + dep + ' for the staged signer');
        return target;
    }
}

// Replaces `signerDir` with a fresh staging of the signer, as `signer.js`.
function stageSignerFiles(signerDir){
    const example = resolveSignerExample();
    fs.rmSync(signerDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(signerDir, 'node_modules', '@dankest-llc'), { recursive: true });
    fs.copyFileSync(example, path.join(signerDir, 'signer.js'));
    fs.writeFileSync(path.join(signerDir, '.env'), FEE_CEILINGS);
    for (const [name, provider] of Object.entries(SIGNER_LINKS))
        fs.symlinkSync(resolveSignerDep(provider), path.join(signerDir, 'node_modules', name), 'dir');
}

module.exports = { stageSignerFiles };
