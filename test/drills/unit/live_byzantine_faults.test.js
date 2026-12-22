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
 * Unit tests for the in-process-of-the-VICTIM byzantine injectors.
 *
 * Driven against duck-typed stand-ins for the hub, so the rules that decide
 * WHAT gets corrupted are pinned without a database or a network. The point
 * being defended: a forging validator must stay CONNECTED and keep voting.
 * If the injector corrupted transport auth too, peers would drop it and the
 * drill would silently degrade into a crash-fault test, which is a strictly
 * weaker adversary than the one the threat model asks about.
 ********************************************************************/

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const proxyquire = require('proxyquire').noCallThru();
const byz = require('../lib/liveByzantineFaults');
const { resolveHubModule } = require('../lib/drillNode');

function fakeHub() {
    const sent = [];
    const hub = {
        consensus: {
            handled: [],
            handleMessage(m) { this.handled.push(m); },
            digest: (c) => 'digest:' + JSON.stringify(c),
            peerManager: { validatorAddr: '10.0.0.1:41000' }
        },
        peerManager: {
            validatorAddr: '10.0.0.1:41000',
            buildEnvelope(type, data) {
                const env = { type, data, sender: this.validatorAddr, sig: 'ab'.repeat(63) + 'c4', sig_pubkey: 'pub' };
                sent.push(env);
                return env;
            }
        }
    };
    return { hub, sent };
}

describe('liveByzantineFaults: what counts as consensus traffic', function () {
    it('forges the whole PBFT family and nothing else', function () {
        for (const t of ['PBFT_PRE_PREPARE', 'PBFT_PREPARE', 'PBFT_COMMIT', 'PBFT_VIEW_CHANGE', 'PBFT_NEW_VIEW']) {
            assert.strictEqual(byz.shouldForge(t), true, t + ' should be forged');
        }
        for (const t of ['HEARTBEAT', 'HANDSHAKE', 'GOV_PROPOSE', 'ATTEST_PREPARE', '', null, undefined]) {
            assert.strictEqual(byz.shouldForge(t), false, String(t) + ' must not be forged');
        }
    });
});

describe('liveByzantineFaults: signature corruption', function () {
    it('produces a different signature of the same length', function () {
        const sig = 'ab'.repeat(63) + 'c4';
        const bad = byz.corruptSignature(sig);
        assert.notStrictEqual(bad, sig);
        assert.strictEqual(bad.length, sig.length);
        assert.match(bad, /^[0-9a-f]+$/);
    });

    it('is deterministic, so a drill result reproduces', function () {
        assert.strictEqual(byz.corruptSignature('00ff'), byz.corruptSignature('00ff'));
    });

    it('leaves an empty or absent signature alone rather than inventing one', function () {
        assert.strictEqual(byz.corruptSignature(''), '');
        assert.strictEqual(byz.corruptSignature(null), null);
    });
});

describe('liveByzantineFaults: silenceConsensus', function () {
    it('drops every consensus message while the listener stays attached', function () {
        const { hub } = fakeHub();
        const listener = (m) => hub.consensus.handleMessage(m);   // the arrow Consensus.start registers
        listener({ type: 'PBFT_PREPARE' });
        assert.strictEqual(hub.consensus.handled.length, 1);

        const restore = byz.silenceConsensus(hub);
        listener({ type: 'PBFT_PREPARE' });
        listener({ type: 'PBFT_COMMIT' });
        assert.strictEqual(hub.consensus.handled.length, 1, 'a silenced node reacted to consensus traffic');

        restore();
        listener({ type: 'PBFT_COMMIT' });
        assert.strictEqual(hub.consensus.handled.length, 2, 'restore() did not put the node back');
    });

    it('refuses a hub with no consensus engine instead of silently doing nothing', function () {
        assert.throws(() => byz.silenceConsensus({}), /no started consensus engine/);
    });
});

describe('liveByzantineFaults: forgeConsensusSignatures', function () {
    it('corrupts PBFT signatures and leaves transport traffic verifiable', function () {
        const { hub } = fakeHub();
        const honest = hub.peerManager.buildEnvelope('PBFT_PREPARE', {}).sig;

        const restore = byz.forgeConsensusSignatures(hub);
        const pbft      = hub.peerManager.buildEnvelope('PBFT_PREPARE', { seq: 1 });
        const heartbeat = hub.peerManager.buildEnvelope('HEARTBEAT', {});

        assert.notStrictEqual(pbft.sig, honest, 'PBFT signature was not forged');
        assert.strictEqual(heartbeat.sig, honest, 'transport signature was forged; the victim will be disconnected');
        assert.strictEqual(restore.forgedCount(), 1);

        restore();
        assert.strictEqual(hub.peerManager.buildEnvelope('PBFT_PREPARE', {}).sig, honest, 'restore() left the victim forging');
    });

    it('keeps the envelope otherwise intact, so the victim is a voter not a stranger', function () {
        const { hub } = fakeHub();
        byz.forgeConsensusSignatures(hub);
        const env = hub.peerManager.buildEnvelope('PBFT_COMMIT', { seq: 9 });
        assert.strictEqual(env.sender, '10.0.0.1:41000');
        assert.strictEqual(env.sig_pubkey, 'pub');
        assert.deepStrictEqual(env.data, { seq: 9 });
    });

    it('refuses a hub with no peer manager', function () {
        assert.throws(() => byz.forgeConsensusSignatures({}), /no started peer manager/);
    });

    it('refuses a peer manager that only exposes the pre-rename method', function () {
        const hub = { peerManager: { ['_build' + 'Envelope']() { return { sig: 'ab' }; } } };
        assert.throws(() => byz.forgeConsensusSignatures(hub), /no started peer manager/);
    });
});

function unitDrillPlan(spec) {
    return Object.assign({}, spec, {
        hosts: [{}],
        nodes: Array.from({ length: spec.count }, (internal, index) => ({
            id: 'v' + index,
            role: index < spec.faults ? 'byzantine' : 'honest',
            hostId: 'unit'
        }))
    });
}

async function startUnitMesh(plan, installations) {
    const handles = plan.nodes.map((node, index) => {
        const { hub } = fakeHub();
        const honest = hub.peerManager.buildEnvelope('PBFT_PREPARE', {}).sig;
        return {
            id: node.id, node, hub, honest, applied: null, restore: null,
            async send(command, args) {
                if (command === 'peers') return { peers: plan.count - 1 };
                if (command === 'quorum') return { quorum: plan.quorum };
                if (command === 'seq') return { seq: 1 };
                if (command === 'alignSeq' || command === 'clearPending') return {};
                if (command === 'isLeader') return { leader: index === 0 };
                if (command === 'getConfig') return { value: this.applied };
                if (command === 'dropDb') return { dropped: true };
                if (command === 'fault') {
                    if (this.restore) { this.restore(); this.restore = null; }
                    if (args.mode === 'forge') {
                        this.restore = byz.forgeConsensusSignatures(this.hub);
                        installations.push({
                            id: this.id,
                            pbft: this.hub.peerManager.buildEnvelope('PBFT_COMMIT', {}).sig,
                            heartbeat: this.hub.peerManager.buildEnvelope('HEARTBEAT', {}).sig,
                            honest: this.honest
                        });
                    }
                    return { mode: args.mode };
                }
                if (command === 'propose') {
                    if (handles.filter((handle) => handle.restore).length <= plan.faults) {
                        const value = args.config.BTC.regtest.node.GAS_PRICE;
                        handles.forEach((handle) => { handle.applied = value; });
                    }
                    return { accepted: true };
                }
                throw new Error('unexpected command ' + command);
            }
        };
    });
    return {
        handles,
        byzantine: () => handles.filter((handle) => handle.node.role === 'byzantine'),
        honest: () => handles.filter((handle) => handle.node.role === 'honest'),
        async stop() { handles.forEach((handle) => { if (handle.restore) handle.restore(); }); }
    };
}

function installDrillHarness(installations) {
    const context = {
        suites: [], registering: null, createWriteStream: fs.createWriteStream,
        mocha: { describe: global.describe, before: global.before, after: global.after, it: global.it },
        env: {
            hosts: process.env.XCHAIN_DRILL_HOSTS, hubPath: process.env.XCHAIN_DRILL_LOCAL_HUB_PATH,
            applyWait: process.env.XCHAIN_DRILL_APPLY_WAIT_MS,
            stallWait: process.env.XCHAIN_DRILL_STALL_WAIT_MS
        }
    };
    global.describe = (name, register) => {
        const suite = { name, tests: [] };
        const parent = context.registering;
        context.registering = suite;
        register.call({ timeout() {} });
        context.registering = parent;
        context.suites.push(suite);
    };
    global.before = (fn) => { context.registering.before = fn; };
    global.after = (fn) => { context.registering.after = fn; };
    global.it = (name, fn) => { context.registering.tests.push({ name, fn }); };
    process.env.XCHAIN_DRILL_HOSTS = 'unit';
    process.env.XCHAIN_DRILL_LOCAL_HUB_PATH = path.resolve(__dirname, '../../../xchain-hub');
    process.env.XCHAIN_DRILL_APPLY_WAIT_MS = '1';
    process.env.XCHAIN_DRILL_STALL_WAIT_MS = '1';
    fs.createWriteStream = () => ({ write() {}, end() {} });
    proxyquire('../physical_byzantine_drill.test', {
        './lib/drillPlan': { planDrill: unitDrillPlan, describePlan: () => 'unit plan' },
        './lib/drillRunner': { startMesh: (plan) => startUnitMesh(plan, installations) },
        './lib/drillVerdict': {
            PASS: 'PASS',
            evaluateLiveness: () => ({ status: 'PASS', phase: 'liveness', reasons: [] }),
            evaluateBoundary: () => ({ status: 'PASS', phase: 'boundary', reasons: [] }),
            evaluateSafetyForge: () => ({ status: 'PASS', phase: 'safety', reasons: [] }),
            summarize: () => ({}), renderReport: () => ''
        }
    });
    return context;
}

function restoreEnv(name, value) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

function restoreDrillHarness(context) {
    Object.assign(global, context.mocha);
    fs.createWriteStream = context.createWriteStream;
    restoreEnv('XCHAIN_DRILL_HOSTS', context.env.hosts);
    restoreEnv('XCHAIN_DRILL_LOCAL_HUB_PATH', context.env.hubPath);
    restoreEnv('XCHAIN_DRILL_APPLY_WAIT_MS', context.env.applyWait);
    restoreEnv('XCHAIN_DRILL_STALL_WAIT_MS', context.env.stallWait);
}

async function proveInstalledDrillFaults() {
    const installations = [];
    const context = installDrillHarness(installations);
    try {
        const suite = context.suites.find((item) => item.name.includes('N=7'));
        assert.ok(suite, 'the physical N=7 drill did not register');
        await suite.before.call({ skip() {} });
        const phaseE = suite.tests.find((test) => test.name.startsWith('E ACTIVE-BFT'));
        const phaseF = suite.tests.find((test) => test.name.startsWith('F EXCLUSION'));
        assert.ok(phaseE, 'the real phase E body is absent');
        assert.ok(phaseF, 'the real phase F body is absent');
        await phaseE.fn();
        const phaseEInstalls = installations.splice(0);
        assert.strictEqual(phaseEInstalls.length, 2, 'phase E did not install f faults');
        await phaseF.fn();
        const phaseFInstalls = installations.splice(0);
        assert.strictEqual(phaseFInstalls.length, 3, 'phase F did not install f+1 faults');
        for (const installed of phaseEInstalls.concat(phaseFInstalls)) {
            assert.notStrictEqual(installed.pbft, installed.honest, installed.id + ' kept an honest PBFT signature');
            assert.strictEqual(installed.heartbeat, installed.honest, installed.id + ' forged transport traffic');
        }
        await suite.after();
    } finally { restoreDrillHarness(context); }
}

describe('liveByzantineFaults: faults installed by drill phases', function () {
    it('the real phase E and F bodies install forging on every selected victim', proveInstalledDrillFaults);
});

const FORGE_SENDER = 'wss://10.0.0.1:41000';

function hubPeerManager(network, addr, identity) {
    const PeerManager = resolveHubModule('src/peers/manager.js');
    const pm = new PeerManager({ HUB_NETWORK: network, P2P_VALIDATOR_ADDR: addr,
        REQUIRE_SIGNATURES: true, P2P_MSG_DEDUP_TTL: 60000 }, null);
    pm.identity = identity;
    pm.setValidatorPubkeys(new Map([[FORGE_SENDER, identity.getPubkeyHex()]]));
    pm.setEffectiveSignerSet(new Set([identity.getPubkeyHex()]));
    return pm;
}

// Pin the envelope network-binding gate to one phase for the duration of fn, so
// each verifier form is exercised whatever a live network's activation reads.
function withBindingPhase(phase, fn) {
    const gates = resolveHubModule('src/consensus/gate_registry.js');
    const binding = resolveHubModule('src/peers/gossip/network_binding.js');
    const key = binding.ENVELOPE_NETWORK_BINDING_ACTIVATION;
    const real = gates.activeAt;
    const activatedAt = Math.floor(Date.now() / 1000) - 60 * 60;
    gates.activeAt = function (gate, network, coin, height, time) {
        if (gate !== key) return real.apply(this, arguments);
        if (phase === 'legacy') return false;
        return phase === 'strict' || time >= activatedAt;
    };
    try {
        assert.strictEqual(binding.bindingPhase('regtest', Date.now()), phase, 'the phase lever did not take');
        return fn();
    } finally { gates.activeAt = real; }
}

function judgeForgedVote(network) {
    const ValidatorIdentity = resolveHubModule('src/validators/identity.js');
    const identity = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
    const victim = hubPeerManager(network, FORGE_SENDER, identity);
    const honestPeer = hubPeerManager(network, 'wss://10.0.0.2:41000', identity);
    const honest = victim.buildEnvelope('PBFT_COMMIT', { seq: 9, configDigest: 'd' });
    const restore = byz.forgeConsensusSignatures({ peerManager: victim });
    const forged = victim.buildEnvelope('PBFT_COMMIT', { seq: 9, configDigest: 'd' });
    const heartbeat = victim.buildEnvelope('HEARTBEAT', { seq: 1 });
    restore();
    const olderVerifier = (env) => ValidatorIdentity.verify(
        ValidatorIdentity.getLegacySignablePayload(env), env.sig, identity.getPubkeyHex());
    const outcome = {};
    return {
        honestAccepted: honestPeer.verifySignature(honest, {}),
        forgedAccepted: honestPeer.verifySignature(forged, outcome),
        forgedReason: outcome.reason,
        heartbeatAccepted: honestPeer.verifySignature(heartbeat, {}),
        olderHonest: olderVerifier(honest),
        olderForged: olderVerifier(forged),
        netBound: typeof forged.net_sig === 'string'
    };
}

describe('liveByzantineFaults: forged votes against the real hub verifier', function () {
    it('an honest peer refuses a forged vote whichever signature it checks', function () {
        for (const [phase, netBound] of [['legacy', false], ['compatibility', true], ['strict', true]]) {
            const v = withBindingPhase(phase, () => judgeForgedVote('regtest'));
            assert.strictEqual(v.netBound, netBound, phase + ' did not exercise the expected envelope form');
            assert.strictEqual(v.honestAccepted, true, phase + ' refused an honest vote; the control is broken');
            assert.strictEqual(v.forgedAccepted, false, phase + ' honest peer counted a forged vote');
            assert.strictEqual(v.forgedReason, undefined, phase + ' refused the forgery for the wrong reason');
            assert.strictEqual(v.olderHonest, true, phase + ' older verifier refused an honest vote');
            assert.strictEqual(v.olderForged, false, phase + ' older verifier would count the forged vote');
        }
    });

    it('a forging victim still sends heartbeats every honest peer accepts', function () {
        for (const phase of ['legacy', 'compatibility', 'strict']) {
            const v = withBindingPhase(phase, () => judgeForgedVote('regtest'));
            assert.strictEqual(v.heartbeatAccepted, true, phase + ' heartbeat was refused');
        }
    });
});

describe('liveByzantineFaults: proposal envelopes', function () {
    it('builds a forged PRE_PREPARE whose digest cannot match its config', function () {
        const config = { BTC: { regtest: { node: { GAS_PRICE: '1' } } } };
        const env = byz.forgedPrePrepare(9100, config, 100);
        assert.strictEqual(env.type, 'PBFT_PRE_PREPARE');
        assert.strictEqual(env.data.seq, 9100);
        assert.strictEqual(env.data.configDigest, 'deadbeef'.repeat(8));
        assert.deepStrictEqual(env.data.config, config);
    });

    it('builds an honest PRE_PREPARE whose digest does match, for equivocation rounds', function () {
        const { hub } = fakeHub();
        const config = { BTC: { regtest: { node: { GAS_PRICE: '2' } } } };
        const env = byz.prePrepareEnvelope(hub.consensus, 42, 0, config, 100);
        assert.strictEqual(env.data.configDigest, hub.consensus.digest(config));
        assert.strictEqual(env.sender, '10.0.0.1:41000');
        assert.strictEqual(env.data.view, 0);
    });
});
