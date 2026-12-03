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

const axios = require('axios')
const config = require('./config')
const { getLogger } = require('./lib/logger')
const logger = getLogger()

// Cap the read waitForTx polls, so a silent node cannot hang it past timeMax.
const READ_TIMEOUT_MS = 15000

// RPC_INVALID_ADDRESS_OR_KEY: the node's "no such transaction" answer to getrawtransaction.
const RPC_TX_NOT_FOUND = -5

// Read the JSON-RPC error code off a failed call, from either reply shape: an HTTP 200
// body (attached by _rpc as rpcCode) or a legacy node's HTTP 500 body that axios rejects.
function rpcErrorCode(e) {
    if (e && e.rpcCode !== undefined) return e.rpcCode
    let body = e && e.response ? e.response.data : undefined
    if (typeof body === 'string') { try { body = JSON.parse(body) } catch (_) { return undefined } }
    return (body && body.error && typeof body.error === 'object') ? body.error.code : undefined
}

function transportDetail(e) {
    const parts = [e && e.message ? e.message : 'request failed']
    if (e && e.code && !parts[0].includes(e.code)) parts.push(e.code)
    if (e && e.response && e.response.status) parts.push('HTTP ' + e.response.status)
    const rpcCode = rpcErrorCode(e)
    if (rpcCode !== undefined) parts.push('RPC ' + rpcCode)
    return parts.join('; ')
}

class BlockchainConnector {
    constructor(url, port, rpcUser, rpcPassword) {
        this.url = "http://"+url+":"+port
        this.rpcUser = rpcUser
        this.rpcPassword = rpcPassword
    }

    async sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async getNetworkInfo(){
        const data = {
            jsonrpc: '2.0',
            method: 'getnetworkinfo',
            id: 1
        };

        const auth = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`).toString('base64');
        const options = {
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Basic ${auth}`
            }
        };

        try {
            const response = await axios.post(this.url, data, options);

            const responseData = response.data;

            if (responseData.result) {
                return responseData.result;
            } else {
                throw new Error('Error getting network info');
            }
        } catch (error) {
            throw new Error(`Error in network request: ${error.message}`);
        }
    }

    async waitForTx(txid, timeMax = 10000){
        const endTime = Date.now() + timeMax

        while (Date.now() < endTime){
            try {
                const txHex = await this.getTransactionHex(txid)
                return true
            } catch(err) {
                await this.sleep(1000)
            }
        }

        return false
    }

    // Always requests getrawtransaction in VERBOSE form, because the only field
    // read below is result.hex, which exists on the verbose object alone. The
    // method used to take a hexFormat flag and forward it as that verbose
    // parameter, which inverted it against its own name: the default true worked
    // by accident, while hexFormat=false made the node answer with a bare hex
    // STRING whose .hex is undefined, so a SUCCESSFUL rpc threw. No caller ever
    // passed the flag, so the parameter is gone rather than repaired.
    async getTransactionHex(txid) {
        try {
            const data = {
                jsonrpc: '2.0',
                method: 'getrawtransaction',
                params: [txid, true],
                id: 1,
            };

            const auth = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`).toString('base64');
            const options = {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Basic ${auth}`
                },
                timeout: READ_TIMEOUT_MS
            };

            const response = await axios.post(this.url, data, options);

            const responseData = response.data;

            if (responseData.result && responseData.result.hex) {
                return responseData.result.hex;
            } else {
                throw new Error('Error getting transaction hex');
            }
        } catch (error) {
            logger.error('getrawtransaction failed: ' + transportDetail(error));
            throw error;
        }
    }

    async broadcastTx(txHex){
        try {
            return await this['_sendRaw']([txHex]);
        } catch (error) {
            // Regtest-only fee-cap recovery. A regtest chain that has accumulated
            // test-tx fee history can push estimatesmartfee up to (or just past)
            // the node's DEFAULT broadcast fee cap (0.10 coin/kvB on modern
            // Bitcoin/Litecoin Core), so a legitimately-built tx is rejected with
            // "Fee exceeds maximum configured by user (... maxfeerate)". Retry once
            // with the cap disabled (maxfeerate = 0 => unlimited). Gated on BOTH
            // the cap error AND a regtest NETWORK, so the numeric maxfeerate arg
            // is only ever sent to a node that just proved it enforces the modern
            // cap; Dogecoin Core 1.14 (2nd arg is a boolean allowhighfees, not a
            // maxfeerate) doesn't cap, so it never reaches this branch. Mirrors the
            // regtest-only psbt.setMaximumFeeRate(100000) the suite already uses.
            const net = String(config.NETWORK || (typeof global !== 'undefined' && global.NETWORK) || '');
            const msg = (error && error.message) || '';
            if (/maxfeerate|Fee exceeds maximum/i.test(msg) && /regtest/i.test(net)) {
                return await this['_sendRaw']([txHex, 0]);
            }
            throw error;
        }
    }

    // Single sendrawtransaction RPC to the coin node. `params` is [hex] or
    // [hex, maxfeerate]. Returns the txid; throws carrying the node's error body.
    async ['_sendRaw'](params){
        try {
            const data = {
                jsonrpc: '2.0',
                method: 'sendrawtransaction',
                params,
                id: 1
            }

            const auth = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`).toString('base64');
            const options = {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Basic ${auth}`
                }
            };

            const response = await axios.post(this.url, data, options);

            const responseData = response.data;

            if (responseData.result) {
                return responseData.result
            } else {
                const nodeError = responseData.error ? JSON.stringify(responseData.error) : 'unknown error';
                throw new Error('Error sending transaction to the node: ' + nodeError);
            }
        } catch (error) {
            // Bitcoin/Litecoin/Dogecoin Core returns the JSON-RPC error body even
            // on HTTP 500 (the wire-format error). Axios rejects on non-2xx, so
            // surface the body it captured (error.response.data); otherwise
            // non-standard-script / dust / sighash rejections would be masked
            // behind a generic axios message. (The caller logs/handles; no
            // console.error here so a recovered regtest fee-cap retry stays quiet.)
            if (error.response) {
                const body = typeof error.response.data === 'string'
                    ? error.response.data
                    : JSON.stringify(error.response.data);
                throw new Error(`Error trying to send a transaction to the node (HTTP ${error.response.status} ${error.response.statusText}): ${body}`);
            }
            throw error;
        }
    }

    async getFeePerKilobyte(blocksNumber) {
        try {
            const data = {
                jsonrpc: '2.0',
                method: 'estimatesmartfee',
                params: [blocksNumber],
                id: 1,
            };

            const auth = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`).toString('base64');
            const options = {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Basic ${auth}`
                }
            };

            const response = await axios.post(this.url, data, options);

            const responseData = response.data;

            if (responseData.result && responseData.result.feerate) {
                return responseData.result.feerate;
            } else {
                return 0.00001000
            }
        } catch (error) {
            logger.error('estimatesmartfee failed: ' + transportDetail(error));
            throw error;
        }
    }

    // --- Generic JSON-RPC + regtest reorg primitives ---------------------------------
    // The class's other methods each duplicate the axios boilerplate; this is a thin
    // generic caller used by the chain/reorg helpers below (added for on-chain reorg
    // e2e: invalidateBlock orphans a sub-chain so the indexer's reorg rollback runs).
    async ['_rpc'](method, params = []){
        const auth = Buffer.from(`${this.rpcUser}:${this.rpcPassword}`).toString('base64');
        const response = await axios.post(this.url, { jsonrpc: '2.0', id: 1, method, params }, {
            headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` }
        });
        const data = response.data;
        if (data.error) {
            const err = new Error(`${method} RPC error: ` + JSON.stringify(data.error));
            err.rpcCode = (typeof data.error === 'object') ? data.error.code : undefined;
            throw err;
        }
        return data.result;
    }
    async getBlockCount(){ return await this['_rpc']('getblockcount'); }
    async getBestBlockHash(){ return await this['_rpc']('getbestblockhash'); }
    async getBlockHash(height){ return await this['_rpc']('getblockhash', [Number(height)]); }
    async invalidateBlock(hash){ return await this['_rpc']('invalidateblock', [hash]); }
    async reconsiderBlock(hash){ return await this['_rpc']('reconsiderblock', [hash]); }
    async getRawMempool(){ return await this['_rpc']('getrawmempool'); }
    // Block contents by hash. verbosity 1 returns the header fields plus `tx` (txid array),
    // which is what a reorg drill needs to enumerate the transactions it is about to orphan.
    async getBlock(hash, verbosity = 1){ return await this['_rpc']('getblock', [hash, Number(verbosity)]); }
    // Push a raw transaction straight at the node, bypassing the encoder. Used to RE-INJECT
    // transactions the node dropped during a deep reorg (see below): Bitcoin Core only
    // resurrects disconnected transactions for the first 10 blocks it disconnects, so a drill
    // that orphans more than that must put them back itself. Returns the txid; throws with the
    // node's reject reason (the caller decides which reasons are benign).
    async sendRawTransaction(txHex){ return await this['_rpc']('sendrawtransaction', [txHex]); }
    // Verbose transaction lookup (needs txindex, which the regtest nodes run). Returns null
    // only when the node answers "no such transaction" (-5); any other failure throws, so a
    // dead node can never read as an orphaned tx. `confirmations` is 0 while in the mempool.
    async getTransaction(txid){
        try { return await this['_rpc']('getrawtransaction', [txid, true]); }
        catch (e) { if (rpcErrorCode(e) === RPC_TX_NOT_FOUND) return null; throw e; }
    }
    // Mine a block containing EXACTLY `txs` (default: none), ignoring the mempool. This is
    // what lets a reorg DROP an orphaned tx: after invalidateBlock, mine empty blocks to build
    // a longer competing chain that excludes the mempool tx. (Bitcoin Core 0.19+ `generateblock`.)
    async generateBlock(address, txs = []){ return await this['_rpc']('generateblock', [address, txs]); }
    // Freeze the node's clock at `timestamp` (unix seconds) so blocks mined afterwards
    // carry a chosen block_time. Used by the COINPay obligation-expiry e2e to jump
    // block_time past COINPAY_EXPIRATION (a time-based, not height-based, deadline)
    // without waiting two real hours. Pass 0 to release the mock and return the node
    // to wall-clock time. Always reset to 0 in a finally so the shared regtest node
    // does not stay time-frozen for other tests.
    async setMockTime(timestamp){ return await this['_rpc']('setmocktime', [Number(timestamp)]); }
}

module.exports = BlockchainConnector
