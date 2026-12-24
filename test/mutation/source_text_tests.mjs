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
 * Tests both mutation phases leave out.
 *
 * Each one judges the checked-in source text or the git history. A mutation
 * sandbox holds instrumented source and no repository, so these tests fail
 * there before any mutant is active. Every other test in the same files runs.
 * test/unit/scripts/stubbed_lane_hermetic.test.js checks each entry still exists.
 */

/** Suites that read source text while loading, so a title filter cannot reach them. */
export const SOURCE_TEXT_FILES = ['test/unit/attestMirror/stack_gate_parity.test.js']

/** Title text of each excluded test, keyed by the file that declares it. */
export const SOURCE_TEXT_TESTS = {
  'test/unit/ci_fast_select.test.js': [
    'maps a changed helper to its unit test and the always-run guards',
    'widens a changed consensus coin module',
    'resolves every selector manifest entry to a tracked file',
    'keeps a documentation-only change to the always-run guards',
    'defers a changed action suite outside the unit runner',
  ],
  'test/unit/coins_conformance.test.js': ['is byte-identical to the canonical xchain-hub copy'],
  'test/unit/fiat_dispenser_pair_isolation.test.js': [
    'nativeFeeHelper still clears ONLY the USD pairs this isolation assumes',
  ],
  'test/unit/helpers/attestMirrorVenue.test.js': ['has no effect on the indexers, which keep the venue root'],
  'test/unit/helpers/seedSentinelClear.test.js': [
    'the no-seed path clears leftovers instead of only skipping',
  ],
  'test/unit/helpers/waitSwallow.test.js': ['finds no swallowed give-up anywhere under test/'],
  'test/unit/scripts/action_suite_count.test.js': [
    'counts the real attestation action suite as ATTEST coverage',
    'README.md states the recounted ACTION-name count and list',
  ],
  'test/unit/scripts/stake_teardown_gate.test.js': [
    'the repo is clean: every STAKE broadcast under test/ is tracked or explained',
  ],
  'test/unit/security/configuration/history_path_leak.test/02_rewriter_agreement.test.js': [
    'the path-purge spec lists only ignored, generated artifacts',
  ],
  'test/unit/security/configuration/history_path_leak.test/03_this_repository.test.js': [
    'Security: no developer-machine paths in git history: this repository',
  ],
  'test/unit/src/xchain_encoder_connector_no_utxos.test.js': [
    'stale-UTXO predicate keys on the reason, not the generic error',
  ],
}

const escaped = Object.values(SOURCE_TEXT_TESTS).flat().map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

/** Mocha parses the slash-delimited form as a regular expression. */
export const SOURCE_TEXT_GREP = `/^(?!.*(?:${escaped.join('|')}))/`
