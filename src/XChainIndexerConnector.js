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
 * XChain End-to-End Test Suite - Indexer Connector
 * 
 * This file handles connecting to XChain indexer instances
 * 
 ********************************************************************/

const axios = require('axios');
const { getLogger } = require('./lib/logger');
// Reads a non-2xx body so a refusal is not mistaken for a dead socket (see the helper)
const { serviceRefusal } = require('./lib/service_refusal');
const logger = getLogger();

// Cap ping/health: waitForIndexedBlock polls health and checks its deadline only
// between requests, so a silent indexer would otherwise hang it. call() stays unbounded.
const PROBE_TIMEOUT_MS = 5000;

class XChainIndexerConnector {
    constructor(url, port, apiKey) {
        this.url = "http://"+url+":"+port
        this.port = port
        this.apiKey = apiKey || null
    }

    async sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async ping(){
        const data = {
            jsonrpc: '2.0',
            method: 'ping',
            id: 1
        }

        let response = null
        try {
            response = await axios.post(this.url, data, { timeout: PROBE_TIMEOUT_MS })
        } catch (err) {
            // A probe keeps its boolean sentinel: callers poll on false. Name the
            // refusal in the log so a gated port is not read as a dead one.
            const refusal = serviceRefusal(err)
            if(refusal) logger.warn('Indexer ' + this.url + ' refused ping: ' + refusal)
            else logger.info(err)
            return false
        }

        if (response.data && response.data.result) {
            return true;
        } else {
            return false
        }
    }

    // Fetch the indexer's health report (sync state + DB circuit-breaker status).
    // Returns the result object on success, or null if the call fails.
    async health(){
        const data = {
            jsonrpc: '2.0',
            method: 'health',
            id: 1
        }

        let response = null
        try {
            response = await axios.post(this.url, data, { timeout: PROBE_TIMEOUT_MS })
        } catch (err) {
            // health() keeps its null sentinel deliberately: waitForIndexedBlock
            // polls it in a loop and must ride out a restarting indexer's non-2xx
            // window rather than abort the run. Name the refusal instead.
            const refusal = serviceRefusal(err)
            if(refusal) logger.warn('Indexer ' + this.url + ' refused health: ' + refusal)
            else logger.info(err)
            return null
        }

        if (response.data && response.data.result) {
            return response.data.result;
        } else {
            return null
        }
    }

    // Generic JSON-RPC call (object params). Returns the result on success, and
    // null only when the request never completed (transport failure). All three
    // error shapes THROW instead of reaching the caller as a value:
    //   - a non-2xx response carrying a JSON-RPC error body, which is how a gated
    //     method refuses an unauthorized call (401, code -32001). Axios rejects
    //     that response, so it arrives at the catch rather than the branches
    //     below; null there made an authentication refusal read as a dead socket.
    //   - a top-level response.data.error, which the router emits for an unknown
    //     method (version skew), a handler that threw outside its own try/catch,
    //     or a malformed body. Coercing it to null made a rejected RPC
    //     indistinguishable from a dead socket and discarded its message.
    //   - the { error: '...' } envelope the indexer returns INSIDE result for a
    //     method-level rejection. That envelope is truthy, so returning it let a
    //     caller that only tests the return for truthiness read a rejected query
    //     as its success payload.
    // The sibling RegtestMinerConnector.unwrap enforces the same contract for
    // the same reason; this is that contract applied to the indexer.
    async call(method, params){
        const data = this.requestData(method, params)
        let response = null
        try {
            const config = this.apiKey ? { headers: { 'x-api-key': this.apiKey } } : {}
            response = await axios.post(this.url, data, config)
        } catch (err) {
            // A gated method answers 401 with an RPC error BODY, and axios rejects
            // it. Coercing that to null broke this method's own contract two lines
            // up and disarmed rollcallHelper.assertGatedReadsReachable, whose catch
            // is what prints the INDEXER_API_KEY sentence; the generic null-result
            // assertion that fired instead never named authentication.
            const refusal = serviceRefusal(err)
            if(refusal) throw new Error('Indexer refused ' + method + ': ' + refusal)
            logger.info('Indexer ' + this.url + ' ' + method + ' failed: ' + (err.code || err.message))
            return null
        }
        return this.resultFromData(response.data, false)
    }

    async callExactFeeQuote(params){
        return this.call('feequoteexact', params)
    }

    // Call a public method without credentials and preserve a method-level
    // refusal so a test can assert its complete result envelope.
    async callPublicResult(method, params){
        const data = this.requestData(method, params)
        let response = null
        try {
            response = await axios.post(this.url, data, {})
        } catch (err) {
            const refusal = serviceRefusal(err)
            if(refusal) throw new Error('Indexer refused ' + method + ': ' + refusal)
            logger.info('Indexer ' + this.url + ' ' + method + ' failed: ' + (err.code || err.message))
            return null
        }
        return this.resultFromData(response.data, true)
    }

    requestData(method, params){
        return {
            jsonrpc: '2.0',
            method: method,
            params: params,
            id: 1
        }
    }

    resultFromData(data, allowResultError){
        if (data && data.error) {
            const err = data.error
            throw new Error(typeof err === 'object' ? (err.message || JSON.stringify(err)) : String(err))
        }
        const result = data ? data.result : undefined
        if (!allowResultError && result && typeof result === 'object' && result.error) {
            throw new Error(String(result.error))
        }
        // Test undefined/null rather than truthiness so a legitimately falsy but
        // DEFINED result (0, "", false) survives instead of collapsing to null.
        return (result === undefined || result === null) ? null : result
    }

    // Effective capability signer set at a block (resolves through the
    // indexer's consensus effective-set query: stake keys minus revocations
    // ∪ active delegated keys backed by the source's aggregate stake).
    // minStake is caller-supplied so tests don't depend on the venue's local
    // MIN_STAKE config. Returns { capability, block_index, count, truncated,
    // validators }, or null on transport failure; a rejected query throws (see
    // call()). Throws when truncated === true (the set hit the indexer's
    // VALIDATOR_QUERY_LIMIT), since a count or membership check on a cut set is
    // meaningless; an older indexer that omits the field passes. Use raw call()
    // to read a truncated set on purpose.
    async getCapabilityValidators(capability, blockIndex, minStake){
        const result = await this.call('getcapabilityvalidators', {
            capability:  capability,
            block_index: Number(blockIndex),
            min_stake:   minStake
        })
        if (result && result.truncated === true) {
            throw new Error('getcapabilityvalidators(' + capability + ') at block ' + blockIndex +
                ' came back TRUNCATED (hit VALIDATOR_QUERY_LIMIT); a count or membership check on it would be meaningless')
        }
        return result
    }

    // Resolve the staking source address that owned/delegated a signing pubkey
    // as of a block (stakes first, then DELEGATE v0 delegations; block-scoped).
    // Returns { source } (source null when unknown), or null on transport
    // failure; a rejected query throws (see call()).
    async getStakeSourceByPubkey(pubkey, blockIndex){
        return await this.call('getstakesourcebypubkey', {
            pubkey:      pubkey,
            block_index: Number(blockIndex)
        })
    }

    // Poll the health endpoint until the indexer has indexed at least
    // `minHeight`. Effective-set queries are block-scoped, so tests must not
    // read the set before the indexer reaches the activation/deactivation
    // block they are asserting about. Returns true once reached, false on timeout.
    async waitForIndexedBlock(minHeight, timeMax = 90000){
        const endTime = Date.now() + timeMax
        while(Date.now() < endTime){
            const health = await this.health()
            if(health && health.lastIndexedBlock !== null && Number(health.lastIndexedBlock) >= Number(minHeight))
                return true
            await this.sleep(1000)
        }
        return false
    }
}

module.exports = XChainIndexerConnector
