#!/usr/bin/env node

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const fs = require('fs')
const path = require('path')
const acorn = require('acorn')
const { MIN_REASON_WORDS, reasonWords } = require('./lib/opt_out_marker')
const { scanNamed } = require('./lib/template_literal')
const { closeParen, crossrefsFrom, findCalls, lineAt } = require('./check-mirror-pendings-lib')

const ROOT = path.resolve(__dirname, '..')
const DEFAULT_INPUTS = [path.join(ROOT, 'test', 'attestMirror')]
const TEST_FILE = /\.test\.js$/
// Read helper modules too: a skip a hook hands to a helper lives there, not in the leg file.
const SOURCE_FILE = /\.js$/
const HOOKS = new Set(['before', 'beforeEach', 'setup'])
const SUITES = new Set(['describe', 'context', 'suite'])
const TESTS = new Set(['it', 'test'])
// Every name MOCHA_CALL declares with, so `<name>.skip(` is read as a declaration, never a runtime skip.
const MOCHA_DECLARERS = new Set(['describe', 'context', 'it', 'specify', 'xdescribe', 'xcontext', 'xit', 'xspecify',
    'suite', 'test', 'before', 'beforeEach', 'setup'])

function parentSuite (call, calls) {
    return calls
        .filter((candidate) => SUITES.has(candidate.kind) && candidate.bodyOpen < call.offset && candidate.bodyClose > call.offset)
        .sort((a, b) => b.bodyOpen - a.bodyOpen)[0] || null
}

function attachedComment (source, line) {
    const lines = source.split('\n')
    let index = line - 2
    if (index < 0 || /^\s*$/.test(lines[index])) return ''
    const collected = []
    if (/^\s*\/\//.test(lines[index])) {
        while (index >= 0 && /^\s*\/\//.test(lines[index])) collected.unshift(lines[index--])
    } else if (/\*\/\s*$/.test(lines[index])) {
        while (index >= 0) {
            collected.unshift(lines[index])
            if (/\/\*/.test(lines[index--])) break
        }
    } else {
        return ''
    }
    return collected.join(' ')
        .replace(/\/\*+|\*\//g, ' ')
        .replace(/(^|\s)(?:\/\/|\*)\s?/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

// Take a reason only from a keyword parenthetical in the title or an attached comment, never the bare title.
function reasonFrom (title, comment) {
    const parenthetical = /\(([^()]*(?:driven|needs?|not\s+drivable|because|reason|see\s+comment)[^()]*)\)/i.exec(title || '')
    // Hold both sources to the reason rule every check-* gate shares, not a length floor.
    if (parenthetical && reasonWords(parenthetical[1]) >= MIN_REASON_WORDS) return parenthetical[1].trim()
    return comment && reasonWords(comment) >= MIN_REASON_WORDS ? comment : ''
}

// Find the innermost block still open at offset inside the call body, or -1 for the body itself.
function enclosingBlockOpen (masked, from, offset) {
    let depth = 0
    for (let i = offset - 1; i > from; i--) {
        if (masked[i] === '}') depth++
        else if (masked[i] === '{') {
            if (depth === 0) return i
            depth--
        }
    }
    return -1
}

// Return the source and code arguments of a console.log that is the statement right before offset, or null.
function previousLogArgs (source, masked, blockStart, offset) {
    // A `return` in front of the skip belongs to the skip's own statement.
    const before = masked.slice(blockStart, offset).replace(/\breturn\s*$/, '').replace(/[\s;]+$/, '')
    if (!before.endsWith(')')) return null
    const close = blockStart + before.length - 1
    let depth = 0
    let open = close
    for (; open >= blockStart; open--) {
        if (masked[open] === ')') depth++
        else if (masked[open] === '(' && --depth === 0) break
    }
    if (open < blockStart || !/console\s*\.\s*log\s*$/.test(masked.slice(blockStart, open))) return null
    return { text: source.slice(open + 1, close), code: masked.slice(open + 1, close) }
}

// Exempt only the venue-down skip itself, judged on code rather than comments: a statement of an
// `if (!up) { ... }` block that reads `.unavailable`, or the statement right after a SKIPPED log
// that says unreachable or cannot-be-driven, or that reads the venue's `.unavailable` in code.
// A skip that merely sits near such text is still reported. bodyOpen is -1 for a helper skip.
function availabilityGuard (source, masked, bodyOpen, offset) {
    const open = enclosingBlockOpen(masked, bodyOpen, offset)
    const blockStart = open === -1 ? bodyOpen + 1 : open + 1
    const head = open === -1 ? '' : masked.slice(bodyOpen + 1, open)
    const unavailableVenue = /\bif\s*\(\s*!\s*up\s*\)\s*$/.test(head) &&
        /\.\s*unavailable\b/.test(masked.slice(blockStart, offset))
    const log = previousLogArgs(source, masked, blockStart, offset)
    const unavailableRail = log !== null && (/SKIPPED[\s\S]*(?:unreachable|cannot be driven)/.test(log.text) ||
        (/SKIPPED/.test(log.text) && /\.\s*unavailable\b/.test(log.code)))
    return unavailableVenue || unavailableRail
}

// Name the function whose body holds offset, for a skip outside any hook or test body.
function enclosingFunctionName (masked, offset) {
    const head = /(?:\bfunction\b\s*([\w$]*)\s*\([^()]*\)|(?:([\w$]+)\s*[=:]\s*)?(?:async\s+)?(?:\([^()]*\)|[\w$]+)\s*=>|\b(?!(?:if|for|while|switch|catch|with)\b)([\w$]+)\s*\([^()]*\))\s*$/
    let open = enclosingBlockOpen(masked, -1, offset)
    while (open !== -1) {
        const found = head.exec(masked.slice(Math.max(0, open - 300), open))
        if (found) return found[1] || found[2] || found[3] || 'anonymous function'
        open = enclosingBlockOpen(masked, -1, open)
    }
    return 'top level'
}

function pendingEntry (file, line, title, claim, comment, kind) {
    return {
        file,
        line,
        title,
        claim,
        comment,
        reason: reasonFrom(claim, comment),
        crossrefs: crossrefsFrom(claim + ' ' + comment),
        kind,
    }
}

function underSuite (suite, title) {
    return suite && suite.title ? suite.title + ' > ' + title : title
}

// Report each skipped test, and each skipped suite with the count of cases it hides.
function declaredPendings (source, file, calls) {
    const pending = []
    for (const call of calls) {
        if (!call.skipped) continue
        const suite = parentSuite(call, calls)
        const comment = attachedComment(source, call.line)
        if (TESTS.has(call.kind)) {
            const title = call.title || '<untitled pending test>'
            pending.push(pendingEntry(file, call.line, underSuite(suite, title), title, comment, 'declared'))
        } else if (SUITES.has(call.kind)) {
            const title = call.title || '<untitled skipped suite>'
            const hidden = calls.filter((c) => TESTS.has(c.kind) && c.offset > call.bodyOpen && c.offset < call.bodyClose)
            const shown = underSuite(suite, title) + ' [skipped suite, ' + hidden.length + ' cases]'
            pending.push(pendingEntry(file, call.line, shown, title, comment, 'suite'))
        }
    }
    return pending
}

function callAncestorMap (source) {
    const ast = acorn.parse(source, {
        ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true,
        allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
    })
    const calls = new Map()
    function visit (node, ancestors) {
        if (!node || typeof node.type !== 'string') return
        if (node.type === 'CallExpression') calls.set(node.start, ancestors)
        const next = ancestors.concat(node)
        for (const value of Object.values(node)) {
            if (Array.isArray(value)) value.forEach((child) => visit(child, next))
            else visit(value, next)
        }
    }
    visit(ast, [])
    return calls
}

function isUnconditionalSkipStatement (callAncestors, container, offset) {
    const ancestors = callAncestors.get(offset) || []
    const statement = ancestors[ancestors.length - 1]
    const direct = statement && (statement.type === 'ExpressionStatement' || statement.type === 'ReturnStatement')
    const body = ancestors.findIndex((node) => node.type === 'BlockStatement' &&
        node.start === container.bodyOpen && node.end - 1 === container.bodyClose)
    return direct && body !== -1 && ancestors.slice(body + 1, -1)
        .every((node) => node.type === 'BlockStatement')
}

// Report a runtime skip, except the standard unavailable-venue guard: this.skip(), or the mocha
// context a hook passes into a helper (mocha.skip()). A skip outside any hook or test body is
// charged to its helper function, since the gate cannot follow the call back to a test.
function runtimePendings (source, file, calls, masked, uncommented) {
    const pending = []
    const callAncestors = callAncestorMap(source)
    const skipCall = /(?<![.$\w])([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*skip\s*\(/g
    let match
    while ((match = skipCall.exec(masked)) !== null) {
        const openParen = match.index + match[0].length - 1
        const receiver = match[1].replace(/\s/g, '').split('.')
        // Bare it.skip/describe.skip calls are declarations. Runtime context skips may carry
        // ignored arguments, while argument-carrying calls on unrelated receivers are not mocha skips.
        if (receiver.length === 1 && MOCHA_DECLARERS.has(receiver[0])) continue
        const hasArguments = uncommented.slice(openParen + 1, closeParen(masked, openParen)).trim() !== ''
        const mochaContext = receiver[0] === 'this' || receiver[receiver.length - 1] === 'mocha'
        if (hasArguments && !mochaContext) continue
        const container = calls
            .filter((call) => call.bodyOpen < match.index && call.bodyClose > match.index)
            .sort((a, b) => b.bodyOpen - a.bodyOpen)
            .find((call) => HOOKS.has(call.kind) || TESTS.has(call.kind))
        if (container && container.skipped) continue
        if (availabilityGuard(source, masked, container ? container.bodyOpen : -1, match.index)) continue
        const line = lineAt(source, match.index)
        const comment = attachedComment(source, line)
        if (!container) {
            const title = enclosingFunctionName(masked, match.index) + ' [helper skip]'
            pending.push(pendingEntry(file, line, title, title, comment, 'helper'))
            continue
        }
        const suite = parentSuite(container, calls)
        if (TESTS.has(container.kind)) {
            const title = container.title || '<untitled test>'
            const entry = pendingEntry(file, line, underSuite(suite, title), title, comment, 'body')
            if (isUnconditionalSkipStatement(callAncestors, container, match.index)) {
                entry.scope = { offset: container.offset }
            }
            pending.push(entry)
            continue
        }
        const suiteTitle = (suite && suite.title) || '<unnamed suite>'
        const entry = pendingEntry(file, line, suiteTitle + ' [' + container.kind + ' hook]', suiteTitle, comment, 'hook')
        if (isUnconditionalSkipStatement(callAncestors, container, match.index))
            entry.scope = suite ? { from: suite.bodyOpen, to: suite.bodyClose } : { from: -1, to: source.length }
        pending.push(entry)
    }
    return pending
}

function parseSource (source, file) {
    const { calls, masked, uncommented } = findCalls(source)
    const pending = declaredPendings(source, file, calls)
        .concat(runtimePendings(source, file, calls, masked, uncommented))
    return { pending: pending.sort((a, b) => a.line - b.line), calls }
}

function walkTests (directory, output) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name)
        if (entry.isDirectory()) walkTests(absolute, output)
        else if (SOURCE_FILE.test(entry.name)) output.push(absolute)
    }
}

function collectFiles (inputs) {
    const files = []
    const missing = []
    for (const input of inputs) {
        const absolute = path.resolve(input)
        if (!fs.existsSync(absolute)) {
            missing.push(input)
            continue
        }
        const stat = fs.statSync(absolute)
        if (stat.isDirectory()) walkTests(absolute, files)
        else if (stat.isFile()) files.push(absolute)
    }
    return { files: [...new Set(files)].sort(), missing }
}

function normalizeTitle (text) {
    return String(text).toLowerCase().replace(/\s+/g, ' ').trim()
}

// Compare a quoted anchor with a case's OWN title (a suite title would vouch for every case under it).
function titleMatchesClaim (anchor, caseTitle) {
    return normalizeTitle(anchor) !== '' && normalizeTitle(anchor) === normalizeTitle(caseTitle)
}

function runtimeSkipCovers (call, pending) {
    return pending.some((item) => item.scope && (item.scope.offset === call.offset ||
        (item.scope.from < call.offset && item.scope.to > call.offset)))
}

// Collect case titles that run: not declaration-skipped, suite-skipped or unconditionally skipped.
function activeCaseTitles ({ calls, pending }) {
    const suites = calls.filter((call) => SUITES.has(call.kind) && call.skipped)
    return calls
        .filter((call) => TESTS.has(call.kind) && !call.skipped && call.title)
        .filter((call) => !suites.some((suite) => suite.bodyOpen < call.offset && suite.bodyClose > call.offset))
        .filter((call) => !runtimeSkipCovers(call, pending))
        .map((call) => call.title)
}

function legFiles (parsedFiles, name) {
    return [...parsedFiles.entries()].filter(([file]) => {
        // Only a leg file can be a cross-reference target; a helper module named zc1_fixture.js is not leg zc1.
        if (!TEST_FILE.test(file)) return false
        const base = path.basename(file, '.test.js').toLowerCase()
        return base === name || base.startsWith(name + '-') || base.startsWith(name + '_')
    })
}

function checkCrossref (item, ref, parsedFiles) {
    const targets = legFiles(parsedFiles, ref.name)
    const fail = (why) => ({ item, name: ref.name, ok: false, why })
    if (!targets.length) return fail('leg file does not exist')
    if (!ref.anchors.length) {
        return fail('leg has no matching active case title: the reference quotes no target case; ' +
            'quote the active case title after the leg name')
    }
    const titles = targets.flatMap(([, parsed]) => activeCaseTitles(parsed))
    const missing = ref.anchors.find((anchor) => !titles.some((title) => titleMatchesClaim(anchor, title)))
    if (missing !== undefined) return fail('leg has no matching active case title: no active case titled "' + missing + '"')
    return { item, name: ref.name, ok: true, why: '' }
}

function resolveCrossrefs (pending, parsedFiles) {
    return pending.flatMap((item) => item.crossrefs.map((ref) => checkCrossref(item, ref, parsedFiles)))
}

function scanPaths (inputs) {
    const selected = collectFiles(inputs)
    const parsedFiles = new Map()
    const pending = []
    for (const absolute of selected.files) {
        const shown = path.relative(process.cwd(), absolute).split(path.sep).join('/')
        const parsed = scanNamed(shown, () => parseSource(fs.readFileSync(absolute, 'utf8'), shown))
        parsedFiles.set(absolute, parsed)
        pending.push(...parsed.pending)
    }
    const crossrefs = resolveCrossrefs(pending, parsedFiles)
    return { files: selected.files, missing: selected.missing, pending, crossrefs }
}

function main () {
    const inputs = process.argv.slice(2)
    const result = scanPaths(inputs.length ? inputs : DEFAULT_INPUTS)

    for (const input of result.missing) {
        console.error('mirror-pendings: input path does not exist: ' + input)
    }
    if (result.files.length === 0) {
        console.error('mirror-pendings: read zero files from input')
        return 1
    }

    for (const item of result.pending) {
        console.log('PENDING ' + item.file + ':' + item.line +
            ' | title: ' + item.title +
            ' | reason: ' + (item.reason || '<none>'))
    }

    const unreasoned = result.pending.filter((item) => !item.reason)
    const unresolved = result.crossrefs.filter((check) => !check.ok)
    console.log('mirror-pendings: read ' + result.files.length + ' file(s); found ' + result.pending.length +
        ' pending; cross-references ' + result.crossrefs.length + '; unreasoned ' + unreasoned.length + '.')

    if (result.pending.length === 0) {
        console.error('mirror-pendings: read ' + result.files.length + ' file(s) but found zero pending tests')
    }
    for (const item of unreasoned) {
        console.error('mirror-pendings: unreasoned pending: ' + item.file + ':' + item.line + ' ' + item.title)
    }
    for (const check of unresolved) {
        console.error('mirror-pendings: unresolved cross-reference ' + check.name + ' at ' +
            check.item.file + ':' + check.item.line + ': ' + check.why)
    }

    return result.missing.length || result.pending.length === 0 || unreasoned.length || unresolved.length ? 1 : 0
}

module.exports = {
    collectFiles,
    parseSource,
    scanPaths,
    titleMatchesClaim,
}

if (require.main === module) process.exit(main())
