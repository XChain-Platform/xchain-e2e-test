#!/usr/bin/env node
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
 * Untracked-stake gate.
 *
 * A fixture STAKE is not scratch state: it joins the venue's REAL capability
 * sets, and nothing took one back out until this gate existed. On the shared BTC
 * regtest that grew oracle_publish from 18 members to 61 and pushed the
 * operator hub's weight share from 69.9% down to 9.1%, which is a checkpoint
 * quorum that can no longer be reached. Every run passed while it happened.
 *
 * The release is automatic for stakes created through test/helpers/stakeHelper
 * (sendStakeV1 / sendStakeV2 / sendStakeV3 / sendStakeV3Invalid), which register them with
 * test/helpers/stakeTeardown so the root afterAll can give them back. A suite
 * that hand-builds its own `STAKE|...` payload and broadcasts it directly
 * bypasses that ledger, and the leak comes straight back with nobody watching.
 * So does an SDK-tier suite that submits `{ action: 'STAKE', params }` and lets
 * the SDK build the payload: the gate counts that object key as a STAKE site
 * too, while a comparison such as `tx.action === 'STAKE'` stays a read.
 *
 * So every raw or SDK-form STAKE broadcast under test/ must do ONE of:
 *
 *   - go through stakeHelper, which registers the stake for release
 *   - book it at broadcast with stakeTeardown.bookBroadcastStake in the same file,
 *     passing addressInfo and signingPubkey once per unmarked raw broadcast
 *   - say why this one never becomes a member, on the payload's own line or in
 *     the comment block directly above it:
 *         // stake-teardown-ok: <reason>
 *     The same marker covers a stake on a FIXED key that a declared dedicated
 *     staking venue keeps seated (the XCALL relay hub key): one key can seat
 *     once, so it cannot accumulate, and releasing it would leave the venue's
 *     own hub unseated.
 *
 * The reason is a sentence, not a pragma, because the distinction that matters
 * is a judgement: an intentionally-REJECTED stake (amount 0, a malformed
 * pubkey, a pubkey already delegated) never enters any capability set and owes
 * the venue nothing, while a valid one that merely looks incidental is exactly
 * the stake that accumulated 43 orphans.
 *
 * Usage:  node bin/check-stake-teardown.js [--list]
 *
 ********************************************************************/

'use strict'

const fs   = require('fs')
const path = require('path')
const { lineComments, markerFor, regexEnd, slashStartsRegex } = require('./lib/line_comments')
const { MIN_REASON_WORDS, optOutMarker } = require('./lib/opt_out_marker')
const { scanNamed, templateInterpolations } = require('./lib/template_literal')

const ROOT     = path.join(__dirname, '..')
const SCAN_DIR = path.join(ROOT, 'test')

// Skip node_modules at any depth; it is vendored code, not a suite.
const SKIP_ANYWHERE = new Set(['node_modules'])

// Skip only the top-level test/unit (helper coverage asserting STAKE payloads as
// strings) and test/codec (offline round-trips); a nested unit/ or codec/ IS scanned.
const SKIP_TOP_LEVEL = new Set(['unit', 'codec'])

const COMMENT_LINE  = /^\s*(?:\/\/|\*)/
const UNKNOWN       = '\u0000'
const NON_STAKE_BUILDERS = new Set([
    'issueCmd', 'issueBindWire', 'issueMessage', 'lockWireV0', 'lockWireV3', 'burnWireV1',
    'buildAttestationResponseAction', 'responseWire', 'requestWire',
])
const NON_STAKE_OPAQUE_PAYLOADS = new Map([
    ['test/actions/controller_policy.test.js', new Set(['wire'])],
    ['test/actions/nft_parity.test.js', new Set(['wire'])],
    ['test/federation/llm_attestation.test.js', new Set(['wirePayload'])],
    ['test/federation/multi_hub_attestation.test.js', new Set(['wirePayload'])],
    ['test/federation/multi_hub_llm_attestation.test.js', new Set(['wirePayload'])],
    ['test/federation/multi_hub_llm_outage.test.js', new Set(['wirePayload'])],
    ['test/federation/multi_hub_node_proof.test.js', new Set(['wirePayload'])],
    ['test/helpers/envelopeHelper.js', new Set(['action'])],
    ['test/helpers/oracleBatchDrive.js', new Set(['wire'])],
    ['test/helpers/oracleBatchVenue.js', new Set(['wire'])],
    ['test/helpers/rollcall_helper/chain_driving.js', new Set(['payload'])],
    ['test/integration/bridge_rail_base.test/support/index.js', new Set(['wire'])],
    ['test/integration/bridge_rail_list_share.test/07_at7_hub_stopped.test.js', new Set(['wire'])],
    ['test/integration/bridge_rail_list_share.test/support/index.js', new Set(['wire'])],
    ['test/integration/bridge_rail_policy.test/support/policy.js', new Set(['wire'])],
    ['test/integration/bridge_rail_token.test/support/token.js', new Set(['wire'])],
    ['test/rail/custody_guard/withdraw.test.js', new Set(['wire'])],
])

// Accept a marker only when its reason is a sentence (shared rule, see bin/lib).
const hasOptOut = optOutMarker('stake-teardown-ok')

function isSkippedDir(name, dir, root){
    return SKIP_ANYWHERE.has(name) || (dir === root && SKIP_TOP_LEVEL.has(name))
}

function walk(dir, acc, root = dir){
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })){
        if (entry.isDirectory()){
            if (isSkippedDir(entry.name, dir, root)) continue
            walk(path.join(dir, entry.name), acc, root)
        } else if (entry.name.endsWith('.js')){
            acc.push(path.join(dir, entry.name))
        }
    }
    return acc
}

// Accept a marker on the payload's own line or in the comment block directly above it.
function optedOut(lines, comments, line){
    return markerFor(lines, comments, line, hasOptOut) !== null
}

const SIMPLE_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' }

function decodeEscape(source, start){
    const escaped = source[start + 1]
    if (escaped === '\n') return { value: '', next: start + 2, newlines: 1 }
    if (escaped === '\r'){
        const next = source[start + 2] === '\n' ? start + 3 : start + 2
        return { value: '', next, newlines: 1 }
    }
    if (SIMPLE_ESCAPES[escaped] !== undefined){
        return { value: SIMPLE_ESCAPES[escaped], next: start + 2, newlines: 0 }
    }
    if (escaped === '0' && !/\d/.test(source[start + 2] || '')){
        return { value: '\0', next: start + 2, newlines: 0 }
    }
    if (escaped === 'x' && /^[0-9a-f]{2}$/i.test(source.slice(start + 2, start + 4))){
        return { value: String.fromCharCode(parseInt(source.slice(start + 2, start + 4), 16)),
            next: start + 4, newlines: 0 }
    }
    const codePoint = escaped === 'u' && /^\{([0-9a-f]{1,6})\}/i.exec(source.slice(start + 2))
    if (codePoint && parseInt(codePoint[1], 16) <= 0x10ffff){
        return { value: String.fromCodePoint(parseInt(codePoint[1], 16)),
            next: start + 2 + codePoint[0].length, newlines: 0 }
    }
    if (escaped === 'u' && /^[0-9a-f]{4}$/i.test(source.slice(start + 2, start + 6))){
        return { value: String.fromCharCode(parseInt(source.slice(start + 2, start + 6), 16)),
            next: start + 6, newlines: 0 }
    }
    return { value: escaped, next: start + 2, newlines: 0 }
}

function quotedToken(source, start, quote, line){
    let i = start + 1, value = '', tokenLine = line
    while (i < source.length){
        if (source[i] === quote) return { end: i + 1, line: tokenLine, value }
        if (source[i] === '\n') tokenLine++
        if (source[i] === '\\' && i + 1 < source.length){
            const decoded = decodeEscape(source, i)
            value += decoded.value
            tokenLine += decoded.newlines
            i = decoded.next
            continue
        }
        value += source[i++]
    }
    return { end: i, line: tokenLine, value }
}

function templateToken(source, start, line){
    const template = templateInterpolations(source, start)
    const quasis = ['']
    let partIndex = 0
    let i = start + 1, tokenLine = line
    while (i < source.length){
        if (source[i] === '`')
            return { end: i + 1, line: tokenLine, value: quasis.join(UNKNOWN), parts: template.parts, quasis }
        if (source[i] === '$' && source[i + 1] === '{'){
            const part = template.parts[partIndex++]
            const end = source[part.codeEnd] === '}' ? part.codeEnd + 1 : part.codeEnd
            tokenLine += (source.slice(i, end).match(/\n/g) || []).length
            quasis.push('')
            i = end
            continue
        }
        if (source[i] === '\n') tokenLine++
        if (source[i] === '\\' && i + 1 < source.length){
            const decoded = decodeEscape(source, i)
            quasis[quasis.length - 1] += decoded.value
            tokenLine += decoded.newlines
            i = decoded.next
        } else quasis[quasis.length - 1] += source[i++]
    }
    return { end: i, line: tokenLine, value: quasis.join(UNKNOWN), parts: template.parts, quasis }
}

// A deliberately small lexer is enough here and keeps this gate runnable before
// npm install. It removes comments, skips regex literals as opaque operands, and
// makes newlines irrelevant to expressions.
function tokensFor(source, from = 0, to = source.length, firstLine = 1, nested = [], regexEnds = new Map()){
    const tokens = []
    let i = from, line = firstLine
    while (i < to){
        if (/\s/.test(source[i])){
            if (source[i++] === '\n') line++
            continue
        }
        if (source.slice(i, i + 2) === '//'){
            while (i < source.length && source[i] !== '\n') i++
            continue
        }
        if (source.slice(i, i + 2) === '/*'){
            i += 2
            while (i < source.length && source.slice(i, i + 2) !== '*/'){
                if (source[i++] === '\n') line++
            }
            i += source.slice(i, i + 2) === '*/' ? 2 : 0
            continue
        }
        const start = i
        if (source[i] === '/' && (regexEnds.has(i) || slashStartsRegex(tokens[tokens.length - 1]))){
            const end = regexEnds.get(i) || regexEnd(source, i)
            if (end !== -1){
                tokens.push({ type: 'regex', value: source.slice(i, end), line, endLine: line, start })
                i = end
                continue
            }
        }
        if (source[i] === "'" || source[i] === '"'){
            const parsed = quotedToken(source, i, source[i], line)
            tokens.push({ type: 'string', value: parsed.value, line, endLine: parsed.line, start })
            i = parsed.end; line = parsed.line
            continue
        }
        if (source[i] === '`'){
            const parsed = templateToken(source, i, line)
            tokens.push({ type: 'template', value: parsed.value, line, endLine: parsed.line, start,
                parts: parsed.parts, quasis: parsed.quasis })
            nested.push(...parsed.parts)
            i = parsed.end; line = parsed.line
            continue
        }
        const number = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)(?:n)?/.exec(source.slice(i))
        if (number){
            tokens.push({ type: 'number', value: number[0], line, endLine: line, start })
            i += number[0].length
            continue
        }
        const identifier = /^[A-Za-z_$][\w$]*/.exec(source.slice(i))
        if (identifier){
            tokens.push({ type: 'identifier', value: identifier[0], line, endLine: line, start })
            i += identifier[0].length
            continue
        }
        const operator = /^(?:===|!==|=>|==|!=|<=|>=|\+\+|--|&&|\|\||\?\?|\+=|-=|\*\*|\?\.)/.exec(source.slice(i))
        const value = operator ? operator[0] : source[i]
        tokens.push({ type: 'punctuator', value, line, endLine: line, start })
        i += value.length
    }
    return tokens
}

// The file's code and every interpolation's code, each lexed as its own stream.
// A stream records the stream it is nested in, which always precedes it.
function tokenStreams(source){
    const streams = []
    const pending = [{ part: { codeStart: 0, codeEnd: source.length, regexEnds: new Map() }, parent: -1 }]
    while (pending.length){
        const { part, parent } = pending.shift()
        const nested = []
        const line = 1 + (source.slice(0, part.codeStart).match(/\n/g) || []).length
        const tokens = tokensFor(source, part.codeStart, part.codeEnd, line, nested, part.regexEnds)
        nested.forEach((inner) => pending.push({ part: inner, parent: streams.length }))
        streams.push({ tokens, parent, part })
    }
    return streams
}

function matching(tokens, start, open, close){
    let depth = 0
    for (let i = start; i < tokens.length; i++){
        if (tokens[i].value === open) depth++
        if (tokens[i].value === close && --depth === 0) return i
    }
    return -1
}

function expressionEnd(tokens, start){
    const opens = { '(': ')', '[': ']', '{': '}' }, closes = new Set(Object.values(opens))
    const stack = []
    const continues = new Set(['+', '-', '*', '/', '%', '&&', '||', '??', '?', ':', '.', '?.', ',', '='])
    for (let i = start; i < tokens.length; i++){
        const value = tokens[i].value
        if (opens[value]) stack.push(opens[value])
        else if (closes.has(value)){
            if (!stack.length) return i
            if (stack[stack.length - 1] === value) stack.pop()
        }
        if (!stack.length && (value === ';' || value === ',')) return i
        const next = tokens[i + 1]
        if (!stack.length && next && next.line > tokens[i].endLine &&
            !continues.has(value) && !continues.has(next.value) && next.value !== '(' && next.value !== '[')
            return i + 1
    }
    return tokens.length
}

// Resolve declarations only where their brace scope encloses the use. Keep an
// interpolation's enclosing bindings as a fallback that its own declarations shadow.
function bindingMap(tokens, inherited = null, inheritedToken = null){
    const bindings = { declarations: new Map(), inherited, inheritedToken, localDeclarations: [] }
    const scope = []
    let nextScope = 0
    for (const token of tokens){
        if (token.value === '}') scope.pop()
        token.scope = scope.slice()
        if (token.value === '{') scope.push(++nextScope)
    }
    for (let i = 0; i + 3 < tokens.length; i++){
        if (!['const', 'let', 'var'].includes(tokens[i].value) ||
            tokens[i + 1].type !== 'identifier' || tokens[i + 2].value !== '=') continue
        const name = tokens[i + 1].value
        const bound = { tokens, start: i + 3, end: expressionEnd(tokens, i + 3), scope: bindings,
            lexicalScope: tokens[i].scope }
        if (!bindings.declarations.has(name)) bindings.declarations.set(name, [])
        bindings.declarations.get(name).push(bound)
        bindings.localDeclarations.push(bound)
    }
    return bindings
}

function scopeContains(outer, inner){
    return outer.length <= inner.length && outer.every((part, index) => part === inner[index])
}

function bindingFor(bindings, name, token){
    const candidates = (bindings.declarations.get(name) || [])
        .filter((bound) => scopeContains(bound.lexicalScope, token.scope || []))
    if (candidates.length){
        const depth = Math.max(...candidates.map((bound) => bound.lexicalScope.length))
        const nearest = candidates.filter((bound) => bound.lexicalScope.length === depth)
        return nearest.length === 1 ? nearest[0] : null
    }
    return bindings.inherited && bindings.inheritedToken
        ? bindingFor(bindings.inherited, name, bindings.inheritedToken) : null
}

function stripParens(tokens, start, end){
    while (tokens[start] && tokens[start].value === '(' && matching(tokens, start, '(', ')') === end - 1){
        start++; end--
    }
    return { start, end }
}

function splitTopLevel(tokens, start, end, delimiter){
    const parts = [], stack = []
    const pairs = { '(': ')', '[': ']', '{': '}' }
    let partStart = start
    for (let i = start; i < end; i++){
        if (pairs[tokens[i].value]) stack.push(pairs[tokens[i].value])
        else if (stack[stack.length - 1] === tokens[i].value) stack.pop()
        else if (!stack.length && tokens[i].value === delimiter){
            parts.push({ start: partStart, end: i }); partStart = i + 1
        }
    }
    parts.push({ start: partStart, end })
    return parts
}

function expressionValue(tokens, bindings, start, end, seen = new Set()){
    ({ start, end } = stripParens(tokens, start, end))
    if (start >= end) return UNKNOWN
    const sums = splitTopLevel(tokens, start, end, '+')
    if (sums.length > 1) return sums.map((p) => expressionValue(tokens, bindings, p.start, p.end, seen)).join('')
    if (end === start + 1){
        const token = tokens[start]
        if (token.type === 'string') return token.value
        if (token.type === 'number'){
            try {
                return token.value.endsWith('n')
                    ? String(BigInt(token.value.slice(0, -1))) : String(Number(token.value))
            } catch {
                return UNKNOWN
            }
        }
        if (token.type === 'template'){
            let value = token.quasis[0]
            token.parts.forEach((part, index) => {
                const resolved = part.tokens
                    ? expressionValue(part.tokens, part.scope, 0, part.tokens.length, seen) : UNKNOWN
                value += resolved + token.quasis[index + 1]
            })
            return value
        }
        const bound = token.type === 'identifier' && !seen.has(token.value)
            ? bindingFor(bindings, token.value, token) : null
        if (bound){
            const nextSeen = new Set(seen); nextSeen.add(token.value)
            return expressionValue(bound.tokens, bound.scope, bound.start, bound.end, nextSeen)
        }
        if (token.type === 'identifier' && ['true', 'false', 'null', 'undefined'].includes(token.value))
            return token.value
        return UNKNOWN
    }
    if (tokens[start].value === '['){
        const close = matching(tokens, start, '[', ']')
        if (close > start && close + 4 < end && tokens[close + 1].value === '.' &&
            tokens[close + 2].value === 'join' && tokens[close + 3].value === '('){
            const callClose = matching(tokens, close + 3, '(', ')')
            if (callClose === end - 1){
                const separator = expressionValue(tokens, bindings, close + 4, callClose, seen)
                return splitTopLevel(tokens, start + 1, close, ',')
                    .map((p) => expressionValue(tokens, bindings, p.start, p.end, seen)).join(separator)
            }
        }
    }
    return UNKNOWN
}

function isStake(value){
    return value === 'STAKE' || /^STAKE(?:\u0000)*\|/.test(value)
}

function unknownPatternMatchesStake(value){
    if (!value.includes(UNKNOWN)) return false
    const escaped = value.split(UNKNOWN).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return new RegExp('^' + escaped.join('.*') + '$').test('STAKE')
}

function couldStartStake(value){
    if (isStake(value)) return true
    const separator = value.indexOf('|')
    const head = separator < 0 ? value : value.slice(0, separator)
    return unknownPatternMatchesStake(head)
}

function couldEqualStake(value){
    if (value === 'STAKE') return true
    return !value.startsWith(UNKNOWN) && unknownPatternMatchesStake(value)
}

function originFor(tokens, bindings, start, end, seen = new Set()){
    ({ start, end } = stripParens(tokens, start, end))
    const direct = end === start + 1 && tokens[start].type === 'identifier' &&
        !seen.has(tokens[start].value) ? bindingFor(bindings, tokens[start].value, tokens[start]) : null
    if (direct){
        const nextSeen = new Set(seen); nextSeen.add(tokens[start].value)
        return originFor(direct.tokens, direct.scope, direct.start, direct.end, nextSeen)
    }
    for (let i = start; i < end; i++){
        const token = tokens[i]
        const value = token.type === 'string' || token.type === 'template'
            ? expressionValue(tokens, bindings, i, i + 1, seen) : ''
        if ((token.type === 'string' || token.type === 'template') &&
            (value.startsWith('STAKE') || value === 'ST')) return token
        const bound = token.type === 'identifier' && !seen.has(token.value)
            ? bindingFor(bindings, token.value, token) : null
        if (bound && isStake(expressionValue(bound.tokens, bound.scope, bound.start, bound.end))){
            return originFor(bound.tokens, bound.scope, bound.start, bound.end, new Set([...seen, token.value]))
        }
    }
    return tokens[start]
}

function joinedStake(tokens, bindings, start){
    const close = matching(tokens, start, '[', ']')
    if (close < 0 || tokens[close + 1]?.value !== '.' || tokens[close + 2]?.value !== 'join' ||
        tokens[close + 3]?.value !== '(') return null
    const callClose = matching(tokens, close + 3, '(', ')')
    if (callClose < 0) return null
    const separator = expressionValue(tokens, bindings, close + 4, callClose)
    if (separator !== '|') return null
    for (const part of splitTopLevel(tokens, start + 1, close, ',')){
        if (couldEqualStake(expressionValue(tokens, bindings, part.start, part.end)))
            return originFor(tokens, bindings, part.start, part.end)
    }
    return null
}

function calledBuilder(tokens, bindings, start, end, seen = new Set()){
    ({ start, end } = stripParens(tokens, start, end))
    const direct = end === start + 1 && tokens[start]?.type === 'identifier' &&
        !seen.has(tokens[start].value) ? bindingFor(bindings, tokens[start].value, tokens[start]) : null
    if (direct){
        const nextSeen = new Set(seen); nextSeen.add(tokens[start].value)
        return calledBuilder(direct.tokens, direct.scope, direct.start, direct.end, nextSeen)
    }
    let open = start
    while (tokens[open] && tokens[open].value !== '(') open++
    if (open === start || matching(tokens, open, '(', ')') !== end - 1) return null
    for (let i = start; i < open; i++){
        if (tokens[i].type !== 'identifier' && tokens[i].value !== '.' && tokens[i].value !== '?.') return null
    }
    return tokens[open - 1].type === 'identifier' ? tokens[open - 1].value : null
}

function isStakeHelperBuilt(tokens, bindings, start, end, seen = new Set()){
    ({ start, end } = stripParens(tokens, start, end))
    const direct = end === start + 1 && tokens[start]?.type === 'identifier' &&
        !seen.has(tokens[start].value) ? bindingFor(bindings, tokens[start].value, tokens[start]) : null
    if (direct){
        const nextSeen = new Set(seen); nextSeen.add(tokens[start].value)
        return isStakeHelperBuilt(direct.tokens, direct.scope, direct.start, direct.end, nextSeen)
    }
    let open = start
    while (tokens[open] && tokens[open].value !== '(') open++
    if (open === start || matching(tokens, open, '(', ')') !== end - 1) return false
    return tokens.slice(start, open).some((token) => token.type === 'identifier' && token.value === 'stakeHelper')
}

function isKnownNonStakePayload(tokens, rel, start, end){
    ({ start, end } = stripParens(tokens, start, end))
    if (tokens[start]?.value === '{') return rel === 'test/regression/transaction.regression.js'
    if (end !== start + 1 || tokens[start]?.type !== 'identifier') return false
    return NON_STAKE_OPAQUE_PAYLOADS.get(rel)?.has(tokens[start].value) || false
}

const FALSY_WORDS = new Set(['null', 'undefined', 'false', 'NaN'])

// True when the span can only evaluate to a value the ledger refuses: a falsy
// literal, a void expression, or a binding whose initializer is one.
function staticallyFalsy(tokens, bindings, start, end, seen = new Set()){
    ({ start, end } = stripParens(tokens, start, end))
    if (start >= end) return true
    const first = tokens[start]
    if (first.value === 'void' && first.type === 'identifier') return end > start + 1
    if (end === start + 1 && (first.type === 'string' || first.type === 'template')) return first.value === ''
    if (end === start + 1 && first.type === 'identifier'){
        if (FALSY_WORDS.has(first.value)) return true
        if (seen.has(first.value)) return false
        const bound = bindingFor(bindings, first.value, first)
        if (!bound) return false
        return staticallyFalsy(bound.tokens, bound.scope, bound.start, bound.end, new Set([...seen, first.value]))
    }
    const digits = tokens.slice(start, end).map((t) => t.value).join('').replace(/^[+-]/, '')
    return /^[0-9.]+$/.test(digits) && Number(digits) === 0
}

// Names the object literal gives a value the ledger can use. An unknown member
// makes earlier keys unknowable; later explicit keys can restore them.
function objectMemberKeys(tokens, bindings, start, end){
    const usable = new Map()
    for (const member of splitTopLevel(tokens, start, end, ',')){
        if (member.start >= member.end) continue
        const key = tokens[member.start]
        if (!key || (key.type !== 'identifier' && key.type !== 'string')){
            usable.clear()
            continue
        }
        if (member.end === member.start + 1){
            usable.set(key.value, !staticallyFalsy(tokens, bindings, member.start, member.end))
            continue
        }
        if (tokens[member.start + 1]?.value !== ':'){
            usable.clear()
            continue
        }
        usable.set(key.value, !staticallyFalsy(tokens, bindings, member.start + 2, member.end))
    }
    return usable
}

function validBookSpec(tokens, bindings, start, end){
    ({ start, end } = stripParens(tokens, start, end))
    if (tokens[start]?.value !== '{' || matching(tokens, start, '{', '}') !== end - 1) return false
    const usable = objectMemberKeys(tokens, bindings, start + 1, end - 1)
    return usable.get('addressInfo') === true && usable.get('signingPubkey') === true
}

function registrationCount(tokens, bindings){
    let count = 0
    for (let i = 0; i + 3 < tokens.length; i++){
        const method = tokens[i + 2].value
        if (tokens[i].value !== 'stakeTeardown' || tokens[i + 1].value !== '.' ||
            method !== 'bookBroadcastStake' || tokens[i + 3].value !== '(') continue
        const close = matching(tokens, i + 3, '(', ')')
        if (close < 0) continue
        const args = splitTopLevel(tokens, i + 4, close, ',')
        if (args.length && validBookSpec(tokens, bindings, args[0].start, args[0].end)) count++
    }
    return count
}

// Return the value span of an object-literal `action:` key, else null (the `:` after a key is not a comparison).
function actionValueSpan(tokens, i){
    const key = tokens[i]
    if (key.value !== 'action' || (key.type !== 'identifier' && key.type !== 'string')) return null
    if (tokens[i + 1]?.value !== ':' || !['{', ','].includes(tokens[i - 1]?.value)) return null
    return { start: i + 2, end: expressionEnd(tokens, i + 2) }
}

function siteCollector(lines, comments, rel){
    const sitesByOrigin = new Map()
    const callsByOrigin = new Map()
    const ignored = (token) => !token || COMMENT_LINE.test(lines[token.line - 1]) ||
        optedOut(lines, comments, token.line)
    const siteFor = (token) => ({ file: rel, line: token.line, text: lines[token.line - 1].trim() })
    const add = (token) => {
        if (!ignored(token)) sitesByOrigin.set(token.start, siteFor(token))
    }
    const addCall = (origin, call) => {
        if (ignored(origin)) return
        add(origin)
        if (!callsByOrigin.has(origin.start)) callsByOrigin.set(origin.start, new Map())
        callsByOrigin.get(origin.start).set(call.start, ignored(call) ? null : siteFor(call))
    }
    const counted = () => {
        const entries = []
        for (const [originStart, originSite] of sitesByOrigin){
            const calls = callsByOrigin.get(originStart)
            if (!calls) entries.push([originStart, originSite])
            else if (calls.size === 1){
                if ([...calls.values()][0]) entries.push([originStart, originSite])
            } else for (const entry of calls) if (entry[1]) entries.push(entry)
        }
        return entries.sort((a, b) => a[1].line - b[1].line || a[0] - b[0]).map((entry) => entry[1])
    }
    return { add, addCall, counted }
}

function scanTokenStream(tokens, bindings, collector, rel){
    for (let i = 0; i < tokens.length; i++){
        const token = tokens[i]
        const literalValue = token.type === 'string' || token.type === 'template'
            ? expressionValue(tokens, bindings, i, i + 1) : ''
        if (literalValue !== 'STAKE' && isStake(literalValue)) collector.add(token)
        if (token.value === '[') collector.add(joinedStake(tokens, bindings, i))
        const action = actionValueSpan(tokens, i)
        if (action && couldEqualStake(expressionValue(tokens, bindings, action.start, action.end)))
            collector.add(originFor(tokens, bindings, action.start, action.end))
        if (token.value !== 'createAndSendTransaction' || tokens[i + 1]?.value !== '(') continue
        const close = matching(tokens, i + 1, '(', ')')
        // A parameter list followed by a body is the helper's own definition, not a broadcast.
        if (close < 0 || tokens[close + 1]?.value === '{') continue
        const args = splitTopLevel(tokens, i + 2, close, ',')
        if (args.length < 2) continue
        const payload = args[1]
        const value = expressionValue(tokens, bindings, payload.start, payload.end)
        const joined = tokens[payload.start]?.value === '['
            ? joinedStake(tokens, bindings, payload.start) : null
        let origin = null
        if (isStake(value)) origin = originFor(tokens, bindings, payload.start, payload.end)
        else if (joined) origin = joined
        // Treat an unresolved head as unresolved even when the payload tail is literal.
        else if (couldStartStake(value) &&
            !isStakeHelperBuilt(tokens, bindings, payload.start, payload.end) &&
            !isKnownNonStakePayload(tokens, rel, payload.start, payload.end)){
            const builder = calledBuilder(tokens, bindings, payload.start, payload.end)
            if (!builder || !NON_STAKE_BUILDERS.has(builder))
                origin = originFor(tokens, bindings, payload.start, payload.end)
        }
        if (origin) collector.addCall(origin, token)
    }
}

function scanLines(lines, rel){
    const source = lines.join('\n')
    const streams = scanNamed(rel, () => tokenStreams(source))
    const scopes = []
    for (const stream of streams){
        const parentTokens = streams[stream.parent]?.tokens || []
        const inheritedToken = parentTokens.find((token) => token.parts?.includes(stream.part)) || null
        scopes.push(bindingMap(stream.tokens, scopes[stream.parent], inheritedToken))
    }
    streams.forEach((stream, k) => {
        stream.part.tokens = stream.tokens
        stream.part.scope = scopes[k]
    })
    const comments = scanNamed(rel, () => lineComments(source))
    const collector = siteCollector(lines, comments, rel)

    streams.forEach(({ tokens }, k) => {
        for (const bound of scopes[k].localDeclarations){
            if (isStake(expressionValue(tokens, bound.scope, bound.start, bound.end)))
                collector.add(originFor(tokens, bound.scope, bound.start, bound.end))
        }
        scanTokenStream(tokens, scopes[k], collector, rel)
    })

    const sites = collector.counted()
    // One registration books one broadcast. A static scan cannot pair them, so a
    // shortfall flags every unmarked site in the file.
    const registrations = streams.reduce((sum, { tokens }, k) => sum + registrationCount(tokens, scopes[k]), 0)
    return sites.length > registrations ? sites : []
}

function scanFile(file){
    return scanLines(
        fs.readFileSync(file, 'utf8').split('\n'),
        path.relative(ROOT, file).split(path.sep).join('/'),
    )
}

function scan(){
    const hits = []
    for (const f of walk(SCAN_DIR, []).sort()) hits.push(...scanFile(f))
    return hits
}

function main(){
    const hits = scan()

    if (process.argv.includes('--list'))
        hits.forEach((h) => console.log(`${h.file}:${h.line}  ${h.text}`))

    if (!hits.length){
        console.log('stake-teardown: every STAKE broadcast under test/ is tracked for release, or says why it need not be.')
        return 0
    }

    console.error(`stake-teardown: ${hits.length} STAKE broadcast(s) bypass the release ledger:`)
    hits.forEach((h) => console.error(`  ${h.file}:${h.line}  ${h.text}`))
    console.error('A stake nothing registers is a stake nothing gives back, and the shared venue keeps it')
    console.error('in its capability set for good.')
    console.error('Fix a site by staking through test/helpers/stakeHelper, or by calling')
    console.error('stakeTeardown.bookBroadcastStake({ addressInfo, signingPubkey }) for the stake you broadcast.')
    console.error('If this stake can never')
    console.error('become a capability member, say why on its own line or the one above,')
    console.error('in a reason of at least ' + MIN_REASON_WORDS + ' words on the marker line:')
    console.error('    // stake-teardown-ok: <reason>')
    return 1
}

module.exports = { scan, scanFile, scanLines, walk, hasOptOut }

if (require.main === module) process.exit(main())
