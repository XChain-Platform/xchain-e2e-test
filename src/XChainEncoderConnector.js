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
 * XChain End-to-End Test Suite - Encoder Connector
 * 
 * This file handles connecting to XChain encoder instances
 * 
 ********************************************************************/

const axios = require('axios');
const { getLogger } = require('./lib/logger');
// Reads a non-2xx body so a refusal is not mistaken for a dead socket (see the helper)
const { serviceRefusal } = require('./lib/service_refusal');
const logger = getLogger();

// Cap only the readiness probe: tx building legitimately runs long, so createTx
// and the cancel builder keep the unbounded config.
const PING_TIMEOUT_MS = 5000;

// Name the encoder's own refusal (401 key gate, 429 limiter or shed) beside axios's
// status text; a responseless failure keeps the bare transport message.
function transportDetail(err) {
    const refusal = serviceRefusal(err)
    const message = err && err.message
    return refusal ? 'encoder refused (' + refusal + '; ' + message + ')' : message
}

// The Error for a JSON-RPC error body. It keeps the encoder's code and reason
// (rpcCode, rpcReason, rpcData) beside the message, so a caller branches on the
// encoder's stable reason (NO_UTXOS: code -32010, data.reason) rather than on its
// wording or on the generic -32603 every unrelated fault also returns.
function rpcBodyError(prefix, rpcErr) {
    const detail = rpcErr ? (rpcErr.message || JSON.stringify(rpcErr)) : 'no result and no error returned'
    const error = new Error(prefix + detail)
    error.rpcCode = rpcErr && typeof rpcErr.code === 'number' ? rpcErr.code : null
    error.rpcData = rpcErr && rpcErr.data && typeof rpcErr.data === 'object' ? rpcErr.data : null
    error.rpcReason = error.rpcData && typeof error.rpcData.reason === 'string' ? error.rpcData.reason : null
    return error
}

class XChainEncoderConnector {
    constructor(url, port, apiKey = null) {
        this.url = "http://"+url+":"+port
        this.port = port
        this.apiKey = apiKey || null
        // Mirror the encoder's opt-in API_KEY gate (xchain-encoder/src/api.js reads
        // x-api-key and 401s every JSON-RPC method, ping included): when a key is
        // configured, attach it to every request so a keyed encoder does not 401 the
        // harness at bootstrap. No key -> no header and a byte-identical request to
        // before, so existing two-arg callers are unaffected.
        this.reqConfig = this.apiKey ? { headers: { 'x-api-key': this.apiKey } } : {}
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
            response = await axios.post(this.url, data, { ...this.reqConfig, timeout: PING_TIMEOUT_MS })
        } catch (err) {
            // A probe keeps its boolean sentinel: callers poll on false. Name the
            // refusal in the log so a refused key is not read as a dead encoder.
            const refusal = serviceRefusal(err)
            if (refusal) logger.warn('Encoder ' + this.url + ' refused ping: ' + refusal)
            else logger.info('Encoder ' + this.url + ' ping failed: ' + transportDetail(err))
            return false
        }

        if (response.data && response.data.result) {
            return true;
        } else {
            return false
        }
    }

    // Rebuild the key-path cancel of an unrevealed envelope commit (spec §3.5)
    // from the persisted recovery record alone: {commit outpoint, value, internal
    // key, tapleaf hash} plus where the funds should go. The encoder holds no state
    // between calls, so this genuinely reconstructs the BIP341 tweak from the record
    // rather than from anything left over from the build; losing that record is what
    // strands the commit's value in an address the wallet cannot re-derive.
    // Send replacebyfee only when given, untouched, so the encoder's strict validator judges it.
    async createEnvelopeCancelTx({ commitTxid, commitVout, commitValue, internalPubkey, tapleafHash, destination, feePerKb = null, replacebyfee }){
        const dataToSend = {
            jsonrpc: '2.0',
            method: 'create_envelope_cancel_tx',
            params: { commitTxid, commitVout, commitValue, internalPubkey, tapleafHash, destination, feePerKb },
            id: 1
        }
        if (replacebyfee !== undefined) dataToSend.params.replacebyfee = replacebyfee

        let response = null
        try {
            response = await axios.post(this.url, dataToSend, this.reqConfig)
        } catch (err){
            throw new Error('Error trying to create an envelope cancel tx: ' + transportDetail(err))
        }

        if (response.data.result) return response.data.result
        throw rpcBodyError('Error trying to create an envelope cancel tx: ', response.data && response.data.error)
    }

    // `compress` is TRI-STATE and deliberately last: null/undefined leaves the
    // encoder's own default in force (XCHAIN_COMPRESSION_DEFAULT, on unless the
    // deploy sets it off), while true/false are the caller's explicit choice.
    // Every existing caller omits it and keeps the shipped behaviour.
    // `extra` carries the newer create_tx fields (feePerKb, dust, feeQuote,
    // attachPrevTx, options); each is sent only when given, so omitting it keeps the old payload.
    async createTx(utxosList, pubkey, customOutputs, data, rawData, exactFee, rbf, outputType, changeAddress, p2shHash, p2shHex, compressedPubKey, unconfirmed, compress = null, extra = {}){
        const dataToSend = {
            jsonrpc: '2.0',
            method: 'create_tx',
            params: {
                compress:compress,
                utxos:utxosList,
                pubkey:pubkey,
                customOutputs:customOutputs,
                data:data,
                rawData:rawData,
                fee:exactFee,
                rbf:rbf,
                encoding:outputType,
                change:changeAddress,
                p2shHash:p2shHash,
                p2shHex:p2shHex,
                compressedPubKey:compressedPubKey,
                unconfirmed:unconfirmed
            },
            id: 1
        }
        // Forward each extra field as given, untouched, so the encoder's strict validators judge it.
        const extras = extra == null ? {} : extra
        for (const key of ['feePerKb', 'dust', 'feeQuote', 'attachPrevTx', 'options']){
            if (extras[key] !== undefined) dataToSend.params[key] = extras[key]
        }

        let response = null
        try{
            response = await axios.post(this.url, dataToSend, this.reqConfig)
        } catch (err){
            logger.info('Encoder ' + this.url + ' create_tx failed: ' + transportDetail(err))
            throw new Error('Error trying to create a tx with the encoder module: ' + transportDetail(err));
        }

        if (response.data.result) {
            return response.data.result;
        } else {
            // The stale-UTXO retry helpers key on rpcReason NO_UTXOS: the tracker
            // had not yet indexed the change output the previous tx left.
            throw rpcBodyError('Error trying to create a tx with the encoder module: ', response.data && response.data.error);
        }
    }
}

module.exports = XChainEncoderConnector
