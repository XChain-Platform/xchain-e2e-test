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

function safeLogValue(value) {
    let current = value;
    let axiosError = null;
    for (let depth = 0; current && depth < 8; depth++) {
        if (current.isAxiosError === true) {
            axiosError = current;
            break;
        }
        current = current.cause;
    }
    if (!axiosError) return value;

    const outer = value !== axiosError && value && value.message
        ? `${value.name || 'Error'}: ${value.message}; caused by `
        : '';
    const parts = [`${axiosError.name || 'AxiosError'}: ${axiosError.message || 'request failed'}`];
    if (axiosError.code) parts.push(`code=${axiosError.code}`);
    if (axiosError.response && axiosError.response.status) {
        parts.push(`status=${axiosError.response.status}`);
    }
    return outer + parts.join(' ');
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
