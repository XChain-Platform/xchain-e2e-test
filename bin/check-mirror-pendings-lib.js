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

const { templateInterpolations } = require('./lib/template_literal')

// Match the x-prefixed skip aliases too; the lookbehind keeps a member call such as re.test( out.
const MOCHA_CALL = /(?<![.$\w])(x?(?:describe|context|it|specify)|suite|test|before|beforeEach|setup)(\s*\.\s*skip)?\s*\(/g
const BASE_KIND = { specify: 'it', xspecify: 'it', xit: 'it', xdescribe: 'describe', xcontext: 'context' }
const TESTS = new Set(['it', 'test'])

function blankRange (target, from, to) {
    for (let i = from; i < to && i < target.length; i++) {
        if (target[i] !== '\n') target[i] = ' '
    }
}

function blankLiteral (source, target, from, to, closer) {
    blankRange(target, from, to)
    if (to - 1 > from && source[to - 1] === closer) target[to - 1] = closer
}

function quotedEnd (source, start, quote) {
    let end = start + 1
    while (end < source.length) {
        if (source[end] === '\\') end += 2
        else if (source[end++] === quote) break
    }
    return end
}

function slashStartsRegex (masked, source, index) {
    let previous = index - 1
    while (previous >= 0 && /\s/.test(masked[previous])) previous--
    const prior = previous < 0 ? '' : masked[previous]
    const word = source.slice(Math.max(0, previous - 9), previous + 1)
    return previous < 0 || '(,=:[!&|?{};+-*%^~<>'.includes(prior) ||
        /\b(?:return|typeof|case|in|of|do|else|yield|await|void|delete|new|instanceof|throw)$/.test(word)
}

function regexEnd (source, start) {
    let end = start + 1, inClass = false
    while (end < source.length && source[end] !== '\n') {
        if (source[end] === '\\') end += 2
        else if (source[end] === '[') { inClass = true; end++ }
        else if (source[end] === ']') { inClass = false; end++ }
        else if (source[end] === '/' && !inClass) {
            end++
            while (/[a-z]/i.test(source[end] || '')) end++
            return end
        } else end++
    }
    return -1
}

// Literals retain a closing boundary so a following division slash still sees an operand.
// Inside interpolation code, regexEnds replaces the context guess, which cannot see past `${`.
function maskRange (source, masked, uncommented, from, to, regexEnds) {
    let i = from
    while (i < to) {
        const c = source[i]
        const next = source[i + 1]
        if (c === '/' && next === '/') {
            const end = source.indexOf('\n', i)
            const stop = Math.min(end === -1 ? source.length : end, to)
            blankRange(masked, i, stop)
            blankRange(uncommented, i, stop)
            i = stop
            continue
        }
        if (c === '/' && next === '*') {
            const end = source.indexOf('*/', i + 2)
            const stop = Math.min(end === -1 ? source.length : end + 2, to)
            blankRange(masked, i, stop)
            blankRange(uncommented, i, stop)
            i = stop
            continue
        }
        if (c === '`') {
            const template = templateInterpolations(source, i)
            const stop = Math.min(template.end, to)
            let literalStart = i
            for (const part of template.parts) {
                if (part.codeStart >= stop) break
                blankRange(masked, literalStart, Math.min(part.codeStart, stop))
                maskRange(source, masked, uncommented, part.codeStart, Math.min(part.codeEnd, stop), part.regexEnds)
                literalStart = Math.min(part.codeEnd, stop)
            }
            blankLiteral(source, masked, literalStart, stop, '`')
            i = stop
            continue
        }
        if (c === '"' || c === "'") {
            const stop = Math.min(quotedEnd(source, i, c), to)
            blankLiteral(source, masked, i, stop, c)
            i = stop
            continue
        }
        if (c === '/' && (regexEnds ? regexEnds.has(i) : slashStartsRegex(masked, source, i))) {
            const end = regexEnds ? regexEnds.get(i) : regexEnd(source, i)
            if (end !== -1) {
                const stop = Math.min(end, to)
                blankRange(masked, i, stop)
                if (end <= to && stop > i) masked[stop - 1] = source[stop - 1]
                i = stop
                continue
            }
        }
        i++
    }
}

function maskNonCode (source) {
    const masked = source.split('')
    const uncommented = source.split('')
    maskRange(source, masked, uncommented, 0, source.length)
    return { masked: masked.join(''), uncommented: uncommented.join('') }
}

function closeBrace (masked, open) {
    let depth = 0
    for (let i = open; i < masked.length; i++) {
        if (masked[i] === '{') depth++
        else if (masked[i] === '}') {
            depth--
            if (depth === 0) return i
        }
    }
    return masked.length
}

function closeParen (masked, open) {
    let depth = 0
    for (let i = open; i < masked.length; i++) {
        if (masked[i] === '(') depth++
        else if (masked[i] === ')') {
            depth--
            if (depth === 0) return i
        }
    }
    return masked.length
}

// Split the masked text between from and to at top-level commas; a trailing empty argument is dropped.
function topLevelArgs (masked, uncommented, from, to) {
    const args = []
    let depth = 0
    let start = from
    for (let i = from; i < to; i++) {
        const c = masked[i]
        if (c === '(' || c === '[' || c === '{') depth++
        else if (c === ')' || c === ']' || c === '}') depth--
        else if (c === ',' && depth === 0) {
            args.push({ start, end: i })
            start = i + 1
        }
    }
    args.push({ start, end: to })
    // Comments are not arguments, while literal values still are.
    return args.filter((arg, index) => index === 0 || index < args.length - 1 ||
        uncommented.slice(arg.start, arg.end).trim() !== '')
}

function lineAt (source, offset) {
    return source.slice(0, offset).split('\n').length
}

function stringAt (source, offset) {
    let i = offset
    while (/\s/.test(source[i] || '')) i++
    const quote = source[i]
    if (quote !== "'" && quote !== '"' && quote !== '`') return null
    let value = ''
    for (i++; i < source.length; i++) {
        if (source[i] === '\\') {
            if (i + 1 < source.length) value += source[++i]
            continue
        }
        if (source[i] === quote) return value
        value += source[i]
    }
    return null
}

function findCalls (source) {
    const { masked, uncommented } = maskNonCode(source)
    const calls = []
    MOCHA_CALL.lastIndex = 0
    let match
    while ((match = MOCHA_CALL.exec(masked)) !== null) {
        const openParen = masked.indexOf('(', match.index)
        const parenClose = closeParen(masked, openParen)
        const args = topLevelArgs(masked, uncommented, openParen + 1, parenClose)
        const last = args[args.length - 1]
        // Look for the callback only at the head of the call's own last argument.
        const callback = last && /^\s*(?:async\s+)?(?:function(?:\s+[\w$]+)?\s*\([^)]*\)|\([^)]*\)\s*=>|[\w$]+\s*=>)\s*\{/
            .exec(masked.slice(last.start, last.end))
        // Without a block body (expression arrow, named function, no callback), the call spans its own parentheses.
        const bodyOpen = callback ? last.start + callback[0].lastIndexOf('{') : openParen
        const bodyClose = callback ? closeBrace(masked, bodyOpen) : parenClose
        const kind = BASE_KIND[match[1]] || match[1]
        // Mocha treats a test declared with a title and no callback as pending.
        const callbackless = TESTS.has(kind) && args.length === 1
        calls.push({
            kind,
            skipped: Boolean(match[2]) || match[1].startsWith('x') || callbackless,
            offset: match.index,
            line: lineAt(source, match.index),
            title: stringAt(source, openParen + 1),
            bodyOpen,
            bodyClose,
        })
    }
    return { calls, masked, uncommented }
}

// Gather each named leg with every case title quoted right after it ('DRIVEN in at2b: "<title>"').
function crossrefsFrom (text) {
    const legs = new Map()
    const matcher = /\b(?:driven|covered)\s+in\s+`?([a-z]+\d+[a-z]?)\b`?(?:\s*[:,]?\s*(["'`])(.+?)\2)?/ig
    let match
    while ((match = matcher.exec(text)) !== null) {
        const name = match[1].toLowerCase()
        if (!legs.has(name)) legs.set(name, { name, anchors: [] })
        if (match[3]) legs.get(name).anchors.push(match[3])
    }
    return [...legs.values()]
}

module.exports = {
    closeParen,
    crossrefsFrom,
    findCalls,
    lineAt,
}
