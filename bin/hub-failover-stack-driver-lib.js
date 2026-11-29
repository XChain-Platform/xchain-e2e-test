'use strict'

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const REPO_ROOT = path.resolve(__dirname, '..')
const MAX_OUTPUT_BYTES = 1024 * 1024

function setting (env, name, fallback) {
    return env[name] === undefined || env[name] === '' ? fallback : env[name]
}

function portSetting (env, name, fallback) {
    const value = Number(setting(env, name, fallback))
    if (!Number.isInteger(value) || value < 1 || value > 65535)
        throw new Error(name + ' must be a TCP port')
    return value
}

function createConfig (env) {
    const nodeDir = path.resolve(setting(env, 'XCHAIN_HUB_FAILOVER_NODE_DIR',
        path.join(REPO_ROOT, '..', 'xchain-node')))
    const composeFile = path.resolve(setting(env, 'XCHAIN_HUB_FAILOVER_COMPOSE_FILE',
        path.join(nodeDir, '.github/hub-failover/compose.yml')))
    return {
        env,
        docker: setting(env, 'XCHAIN_HUB_FAILOVER_DOCKER', 'docker'),
        project: setting(env, 'XCHAIN_HUB_FAILOVER_PROJECT', 'hub-failover'),
        composeFile,
        stateFile: path.resolve(setting(env, 'XCHAIN_HUB_FAILOVER_STATE_FILE',
            path.join(REPO_ROOT, 'tmp/hub-failover-driver-state.json'))),
        feedKey: setting(env, 'HUB_FEED_API_KEY', 'hub-failover-feed'),
        bulkKey: setting(env, 'HUB_API_KEY', 'hub-failover-bulk'),
        readyTimeoutMs: Number(setting(env, 'XCHAIN_HUB_FAILOVER_READY_TIMEOUT_MS', 120000)),
    }
}

function runCommand (command, args, options) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, Object.assign({ stdio: ['ignore', 'pipe', 'pipe'] }, options))
        let stdout = ''
        let stderr = ''
        const append = (current, chunk) => {
            const value = current + chunk.toString('utf8')
            if (Buffer.byteLength(value) > MAX_OUTPUT_BYTES)
                throw new Error('command output exceeded ' + MAX_OUTPUT_BYTES + ' bytes')
            return value
        }
        child.stdout.on('data', (chunk) => {
            try { stdout = append(stdout, chunk) } catch (error) { child.kill('SIGTERM'); reject(error) }
        })
        child.stderr.on('data', (chunk) => {
            try { stderr = append(stderr, chunk) } catch (error) { child.kill('SIGTERM'); reject(error) }
        })
        child.once('error', reject)
        child.once('exit', (code, signal) => {
            if (code === 0) return resolve({ stdout, stderr })
            reject(new Error(command + ' failed (' + (signal || 'exit ' + code) + '): ' + stderr.trim()))
        })
    })
}

function composeArgs (config, args) {
    return ['compose', '-p', config.project, '-f', config.composeFile, ...args]
}

async function compose (config, args) {
    if (!fs.existsSync(config.composeFile))
        throw new Error('two-hub failover compose file not found at ' + config.composeFile)
    return runCommand(config.docker, composeArgs(config, args), { cwd: path.dirname(config.composeFile) })
}

async function dbRows (config, database, sql) {
    const command = 'exec mariadb --batch --skip-column-names -uroot ' +
        '-p"$MARIADB_ROOT_PASSWORD" "$1" -e "$2"'
    const result = await compose(config, ['exec', '-T', 'db', 'sh', '-ec', command, 'sh', database, sql])
    const trimmed = result.stdout.trim()
    return trimmed ? trimmed.split(/\r?\n/).map((line) => line.split('\t')) : []
}

async function runningServices (config) {
    const result = await compose(config, ['ps', '--status', 'running', '--services'])
    return new Set(result.stdout.trim().split(/\r?\n/).filter(Boolean))
}

function hostPort (env, row) {
    return portSetting(env, row.portEnv, row.port)
}

module.exports = { setting, createConfig, compose, dbRows, runningServices, hostPort }
