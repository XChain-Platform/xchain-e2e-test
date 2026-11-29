// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict';

const assert = require('assert');

function buildVenueTransferReadsLib(deps) {
const { mariadb, verdictOf } = deps;

class VenueMethods {
    /**
     * A read against one venue indexer's MIRROR database.
     *
     * A venue indexer keeps two databases and conflating them cost this row a whole drive.
     * `indexerDbName` holds the LEDGER it parsed (tokens, credits, bridge_settlements);
     * `mirrorDbName` holds what `hub_db_sync` copied down from the hub (bridge_transfers,
     * policy_snapshots, capability_snapshots). Drive 7 read `bridge_transfers` out of the
     * ledger database, found 0, and reported that the mirror had never delivered the row,
     * while the mirror database held both rows the whole time.
     */
    async queryMirrorDb(chain, sql, params) {
        const ix = this['_chainIndexer'](chain);
        assert.ok(ix, 'bridgeRailVenue: no venue indexer for ' + chain);
        const db = this.hubDb;
        assert.ok(db, 'bridgeRailVenue: the venue has no hubDb; it is not started');
        assert.ok(/^[A-Za-z0-9_]+$/.test(String(ix.mirrorDbName)),
            'bridgeRailVenue: refusing an unsafe database identifier ' + ix.mirrorDbName);
        let conn = null;
        try {
            conn = await mariadb.createConnection({
                host: db.host, port: parseInt(db.port, 10), user: db.user, password: db.pass,
                database: String(ix.mirrorDbName), connectTimeout: 10000,
            });
            return await conn.query(sql, params || []);
        } finally {
            if (conn) await conn.end().catch(() => {});
        }
    }

    /**
     * The finalized transfers one chain's indexer has been handed by the mirror.
     */
    async mirroredTransfers(chain) {
        try {
            return await this.queryMirrorDb(chain,
                "SELECT transfer_id, src_chain, dest_chain, dest_address, amount, tick, status, " +
                "effective_time FROM bridge_transfers WHERE status <> 'retracted' ORDER BY id ASC");
        } catch (e) {
            // A mirror that has not built the table yet carries no transfers, which is the
            // same answer as an empty one.
            return [];
        }
    }

    /**
     * The verdict one broadcast action carries ON THIS VENUE'S OWN LEDGER.
     *
     * Every `*Helper.send*` in the harness waits on the global `indexerDatabase`, which is
     * the STANDING indexer's database for whichever rail is current. For the BTC legs that
     * is the same chain parsed by the same code and the two agree; for the DOGE legs it is
     * a DIFFERENT LEDGER (this venue replays, the standing node cloned its own history), so
     * a drive that waits there is reading a verdict about a ledger no assertion below is
     * about. AT7's airdrop failed exactly that way on drive 7.
     */
    async verdict(chain, table, txHash, opts) {
        const av = String(chain).toUpperCase() === 'BTC' ? this.btcVenue : this.dogeVenue;
        assert.ok(av, 'bridgeRailVenue: no venue for ' + chain);
        return verdictOf(av, table, txHash, opts);
    }
}

const descriptors = Object.getOwnPropertyDescriptors(VenueMethods.prototype);
delete descriptors.constructor;
return descriptors;
}

module.exports = buildVenueTransferReadsLib;
