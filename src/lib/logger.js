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
 ********************************************************************/

'use strict';

const LEVEL_METHOD = { debug: 'debug', info: 'log', warn: 'warn', error: 'error' };
const SECRET_KEY = /(pass|secret|token|api[_-]?key|auth|credential|cookie)/i;

function scrubText(value) {
    return String(value)
        .replace(/(https?:\/\/[^:/@\s]+:)[^@/\s]+@/gi, '$1[redacted]@')
        .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi, '[redacted]');
}

function axiosSummary(value) {
    let current = value;
    let axiosError = null;
    for (let depth = 0; current && depth < 8; depth++) {
        if (current.isAxiosError === true) {
            axiosError = current;
            break;
        }
        current = current.cause;
    }
    if (!axiosError) return null;

    const outer = value !== axiosError && value && value.message
        ? `${value.name || 'Error'}: ${scrubText(value.message)}; caused by `
        : '';
    const parts = [`${axiosError.name || 'AxiosError'}: ${scrubText(axiosError.message || 'request failed')}`];
    if (axiosError.code) parts.push(`code=${axiosError.code}`);
    if (axiosError.response && axiosError.response.status) {
        parts.push(`status=${axiosError.response.status}`);
    }
    return outer + parts.join(' ');
}

function safeLogValue(value, depth = 0, seen = new Set()) {
    const summary = axiosSummary(value);
    if (summary) return summary;
    if (typeof value === 'string') return scrubText(value);
    if (!value || typeof value !== 'object' || value instanceof Error) return value;
    if (depth >= 4 || seen.has(value)) return '[truncated]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => safeLogValue(item, depth + 1, seen));
    const safe = {};
    for (const [key, item] of Object.entries(value)) {
        safe[key] = /^(config|request)$/i.test(key) || SECRET_KEY.test(key)
            ? '[redacted]' : safeLogValue(item, depth + 1, seen);
    }
    return safe;
}

function getLogger(name) {
    const prefix = name ? `[${name}] ` : '';
    const write = (level, msg, fields) => {
        const fn = console[LEVEL_METHOD[level]] || console['log'];
        const safeMsg = safeLogValue(msg);
        const value = prefix ? `${prefix}${safeMsg}` : safeMsg;
        if (fields && typeof fields === 'object') fn(value, safeLogValue(fields));
        else fn(value);
    };
    return {
        debug: (msg, fields) => write('debug', msg, fields),
        info:  (msg, fields) => write('info', msg, fields),
        warn:  (msg, fields) => write('warn', msg, fields),
        error: (msg, fields) => write('error', msg, fields),
    };
}

module.exports = { getLogger };
