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
 * Stryker Mutation Testing: Phase 2 Configuration
 *
 * Extends Phase 1 by adding the STUBBED integration suites to the test spec:
 * the ones under test/integration/<dir>/, which exercise connectors and db.js
 * against mock fixtures and catch mutations unit tests alone may miss. That is
 * the same selection package.json declares as `test:integration:stubbed`.
 * Creates its sandbox beside this repository so parity and unit suites resolve
 * sibling checkouts from the same platform parent. The npm script requires them.
 *
 * The live suites are deliberately OUT: the top-level test/integration/*.test.js
 * roots AND the same-named test/integration/<root>.test/ directories holding
 * their split parts (the stubbed spec list excludes them). They provision a Docker MariaDB
 * (test/helpers/disposableHubDb.js) or a regtest rail and skip themselves when
 * it is absent, so including any of them makes this phase's score
 * host-dependent: a Docker-less host silently skips those files and still
 * reports a number. A split part runs in its root's lane, so excluding it here
 * drops it from no lane. Docker also does not survive mutation well here, since
 * disposableHubDb.js is itself in the `mutate` list above, so a mutant of the
 * teardown path leaks containers; and `timeoutMS` below is far under live
 * bring-up, which would score live mutants as timeouts rather than survivors.
 * A live mutation tier, if it is ever wanted, belongs in its own serial config.
 *
 * Usage:
 *   npm run test:mutate:integration
 */

import { SOURCE_TEXT_FILES, SOURCE_TEXT_GREP } from './source_text_tests.mjs'

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  mutate: [
    'src/**/*.js',
    'test/helpers/**/*.js',
  ],
  testRunner: 'mocha',
  mochaOptions: {
    spec: [
      'test/unit/**/*.test.js',
      // Stubbed integration only: the seven hermetic directories, named one by one
      // so a new directory (or a live split part) joins only by an explicit edit.
      // Same selection as package.json `test:integration:stubbed`, pinned by
      // test/unit/scripts/stubbed_lane_hermetic.test.js.
      'test/integration/database/**/*.test.js',
      'test/integration/errors/**/*.test.js',
      'test/integration/helpers/**/*.test.js',
      'test/integration/parity/**/*.test.js',
      'test/integration/pipeline/**/*.test.js',
      'test/integration/setup/**/*.test.js',
      'test/integration/state/**/*.test.js',
    ],
    ignore: SOURCE_TEXT_FILES,
    grep: SOURCE_TEXT_GREP,
  },
  coverageAnalysis: 'perTest',
  timeoutMS: 60000,
  timeoutFactor: 2.5,
  concurrency: 2,
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: {
    fileName: 'reports/mutation/phase2.html',
  },
  jsonReporter: {
    fileName: 'reports/mutation/phase2.json',
  },
  thresholds: {
    high: 90,
    low: 70,
    break: null,
  },
  tempDirName: '..',
  // The staged sibling links cannot be copied, so the sandbox stages its own.
  ignorePatterns: ['/xchain-encoder', '/xchain-hub', '/xchain-sdk'],
  buildCommand: 'node bin/stage-siblings.js',
  // This tree has no TypeScript, and the added comment changes pinned file hashes.
  disableTypeChecks: false,
  cleanTempDir: 'always',
}
