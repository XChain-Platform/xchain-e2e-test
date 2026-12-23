#!/usr/bin/env bash
#*********************************************************************
#
# Copyright © 2025-2026 Dankest, LLC
# Based on XChain Platform by Dankest, LLC - https://dankest.llc
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of XChain Platform. Licensed under the GNU Affero
# General Public License v3.0 or later; see LICENSE.md. A commercial
# license (without AGPL source-disclosure terms) is available -
# contact legal@dankest.llc.
#
#*********************************************************************

set -eu

phase=$1
shift
stack=
slot=
leg=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --stack) stack=$2; shift 2 ;;
        --slot) slot=$2; shift 2 ;;
        --leg) leg=$2; shift 2 ;;
        --require) shift 2 ;;
        *) printf 'unknown driver argument: %s\n' "$1" >&2; exit 2 ;;
    esac
done

: "${ATTEST_MIRROR_STACK_ROOT:?ATTEST_MIRROR_STACK_ROOT is required}"
: "${stack:?--stack is required}"
: "${slot:?--slot is required}"
: "${leg:?--leg is required}"

prefix=${ATTEST_MIRROR_STACK_PREFIX:-xca7}
number=$((slot + 1))
project=${prefix}${number}
base=$(( ${ATTEST_MIRROR_PORT_BASE:-62100} + (slot * 100) ))
venue_base=$(( ${ATTEST_MIRROR_VENUE_PORT_BASE:-63400} + (slot * 100) ))
stack_dir=${ATTEST_MIRROR_STACK_ROOT}/${project}
node_bin=${ATTEST_MIRROR_NODE_BIN:-node}
repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
build_hub=${repo_root}/../xchain-hub
mixed_root=${stack_dir}/bf6-mixed/${stack}
bf6_leg=test/attestMirror/barrier_family/bf6_producer_follower_parity.test.js
view_change_leg=test/attestMirror/view_change/mixed_fleet_view_change.test.js
row_root_roll_leg=test/attestMirror/row_root_roll/row_root_rolling_upgrade.test.js
row_root_old_ref=${ROOT_ROLL_OLD_REF:-v1.0.10}
row_root_new_ref=${ROOT_ROLL_NEW_REF:-}
nodeproof_leg=test/federation/multi_hub_node_proof.test.js
nodeproof_override=${repo_root}/test/federation/compose.nodeproof.yml

# The legs that run a mixed fleet and need the prepared previous-release hub tree.
is_mixed_leg() {
    [ "$leg" = "$bf6_leg" ] || [ "$leg" = "$view_change_leg" ]
}

# The leg that upgrades a running fleet needs one hub tree per release it runs. With no
# new ref named, the upgraded hubs run the hub source the stack was built from.
is_row_root_roll_leg() {
    [ "$leg" = "$row_root_roll_leg" ]
}

is_doge_federation_leg() {
    case "$leg" in
        test/federation/anchor_acceptance.test.js|\
        test/federation/anchor_degraded_archive.test.js|\
        test/federation/anchor_election.test.js|\
        test/federation/anchor_fold_acceptance.test.js|\
        test/federation/anchor_fold_falsification.test.js|\
        test/federation/flag_days/anchor_bundle_order.test.js|\
        test/federation/flag_days/archive_match_count.test.js) return 0 ;;
        *) return 1 ;;
    esac
}

# The seated hub carries the capability file every validator install writes, so it runs
# with the same capability config as a validator hub. The floors come from the hub's own
# coins registry, so they cannot drift.
write_doge_federation_capabilities() {
    mkdir -p "${stack_dir}/hub-caps"
    "$node_bin" -e '
const coins = require(require("path").join(process.argv[1], "src", "coins", "index.js"))
const canonical = coins.getCoinConfig("BTC", "regtest").STAKING.CAPABILITIES
const caps = {}
for (const name of Object.keys(canonical)) caps[name] = { MIN_STAKE: String(canonical[name].MIN_STAKE) }
process.stdout.write(JSON.stringify({ CAPABILITIES: caps }, null, 2) + "\n")
' "$build_hub" > "${stack_dir}/hub-caps/capabilities.json"
}

configure_doge_federation_hub() {
    hub_override=${stack_dir}/compose.bridge-hub.yml
    write_doge_federation_capabilities
    # Every value is a double-quoted string: the regtest key is all digits, and
    # an unquoted one parses as a number that compose renders in exponent form.
    printf '%s\n' \
        'services:' \
        '  hub:' \
        '    environment:' \
        '      HUB_NETWORK: "regtest"' \
        '      ORACLE_EPOCH_START: "1704067200000"' \
        '      P2P_VALIDATOR_ADDR: "ws://hub:10001"' \
        '      SIGNING_PRIVKEY_HEX: "0404040404040404040404040404040404040404040404040404040404040404"' \
        '      DOGE_INDEXER_URL: "http://doge-indexer:3004"' \
        '      HUB_CAPABILITY_CONFIG: "/XChainHub/caps/capabilities.json"' \
        '    volumes:' \
        '      - "./hub-caps:/XChainHub/caps:ro"' > "$hub_override"
    docker compose --env-file "${stack_dir}/.env" -p "$project" \
        -f "${stack_dir}/compose.yml" -f "$hub_override" up -d --wait hub
}

setup_default_stack() {
    if [ "$leg" = "$nodeproof_leg" ]; then
        COMPOSE_FILE="${ATTEST_MIRROR_STACK_ROOT}/compose.yml:${nodeproof_override}" \
            "${ATTEST_MIRROR_STACK_ROOT}/setup-stack.sh" "$number" "$base"
        return
    fi
    "${ATTEST_MIRROR_STACK_ROOT}/setup-stack.sh" "$number" "$base"
    if is_doge_federation_leg; then configure_doge_federation_hub; fi
}

setup_hub_failover() {
    compose_source=${repo_root}/../xchain-node/.github/hub-failover/compose.yml
    if [ ! -r "$compose_source" ]; then
        printf 'hub-failover compose file is not readable: %s\n' "$compose_source" >&2
        exit 1
    fi

    mkdir -p "$stack_dir"
    cp "$compose_source" "${stack_dir}/compose.yml"
    umask 077
    rpc_secret=$(openssl rand -hex 16)
    db_secret=$(openssl rand -hex 16)
    printf '%s\n' \
        "RPC_USER=${project}" \
        "RPC_PASSWORD=${rpc_secret}" \
        "DB_PASSWORD=${db_secret}" \
        "DB_HOST_PORT=${base}" \
        "NODE_HOST_PORT=$((base + 1))" \
        "BTC_NODE_HOST_PORT=$((base + 1))" \
        "TRACKER_HOST_PORT=$((base + 2))" \
        "BTC_TRACKER_HOST_PORT=$((base + 2))" \
        "DECODER_HOST_PORT=$((base + 3))" \
        "BTC_DECODER_HOST_PORT=$((base + 3))" \
        "ENCODER_HOST_PORT=$((base + 4))" \
        "BTC_ENCODER_HOST_PORT=$((base + 4))" \
        "INDEXER_HOST_PORT=$((base + 5))" \
        "BTC_INDEXER_HOST_PORT=$((base + 5))" \
        "MINER_HOST_PORT=$((base + 6))" \
        "BTC_MINER_HOST_PORT=$((base + 6))" \
        "EXPLORER_HTTP_HOST_PORT=$((base + 7))" \
        "LTC_EXPLORER_HTTP_HOST_PORT=$((base + 14))" \
        "DOGE_EXPLORER_HTTP_HOST_PORT=$((base + 20))" \
        "BTC_CONTROL_INDEXER_HOST_PORT=$((base + 22))" \
        "EXPLORER_HTTPS_HOST_PORT=$((base + 8))" \
        "HUB_HOST_PORT=$((base + 9))" \
        "HUB_A_HOST_PORT=$((base + 9))" \
        "HUB_A_P2P_HOST_PORT=0" \
        "HUB_B_HOST_PORT=0" \
        "HUB_B_P2P_HOST_PORT=0" \
        "LTC_NODE_HOST_PORT=$((base + 10))" \
        "LTC_TRACKER_HOST_PORT=$((base + 11))" \
        "LTC_DECODER_HOST_PORT=$((base + 12))" \
        "LTC_ENCODER_HOST_PORT=$((base + 13))" \
        "LTC_INDEXER_HOST_PORT=$((base + 23))" \
        "LTC_MINER_HOST_PORT=$((base + 15))" \
        "DOGE_NODE_HOST_PORT=$((base + 16))" \
        "DOGE_TRACKER_HOST_PORT=$((base + 17))" \
        "DOGE_DECODER_HOST_PORT=$((base + 18))" \
        "DOGE_ENCODER_HOST_PORT=$((base + 19))" \
        "DOGE_INDEXER_HOST_PORT=$((base + 24))" \
        "DOGE_MINER_HOST_PORT=$((base + 21))" > "${stack_dir}/.env"
    chmod 600 "${stack_dir}/.env"

    explorer_override=${stack_dir}/compose.explorer-ports.yml
    printf '%s\n' \
        'services:' \
        '  explorer:' \
        '    ports:' \
        '      - "127.0.0.1:${LTC_EXPLORER_HTTP_HOST_PORT}:8080"' \
        '      - "127.0.0.1:${DOGE_EXPLORER_HTTP_HOST_PORT}:8080"' > "$explorer_override"

    set -- --env-file "${stack_dir}/.env" -p "$project" -f "${stack_dir}/compose.yml" \
        -f "$explorer_override"
    identities_file=${RAIL_VALIDATOR_IDENTITIES_FILE:-}
    if [ -n "$identities_file" ]; then
        override=${stack_dir}/compose.identities.yml
        "$node_bin" - "$identities_file" "$override" <<'NODE'
'use strict'
const fs = require('node:fs')
const [input, output] = process.argv.slice(2)
let document
try {
    document = JSON.parse(fs.readFileSync(input, 'utf8'))
} catch (error) {
    throw new Error('cannot read validator identities file: ' + error.message)
}
const validators = document && document.validators
if (!Array.isArray(validators) || validators.length < 2) {
    throw new Error('validator identities file must contain at least two validators')
}
const pair = validators.slice(0, 2).map((validator, index) => {
    const privateKey = validator && (validator.privateKey || validator.privkeyHex)
    const publicKey = validator && (validator.publicKey || validator.pubkeyHex)
    if (!/^[0-9a-fA-F]{64}$/.test(privateKey || '')) {
        throw new Error('validator ' + (index + 1) + ' private key must be 64 hex characters')
    }
    if (!/^[0-9a-fA-F]{64}$/.test(publicKey || '')) {
        throw new Error('validator ' + (index + 1) + ' public key must be 64 hex characters')
    }
    return { privateKey: privateKey.toLowerCase(), publicKey: publicKey.toLowerCase() }
})
const registrations = pair.map((validator, index) => JSON.stringify({
    jsonrpc: '2.0', id: index + 1, method: 'registervalidator',
    params: { signing_pubkey: validator.publicKey, addr: 'ws://hub-' + (index ? 'b' : 'a') + ':10001' },
}))
const register = 'wget -qO- --header="x-api-key: $${HUB_API_KEY}" --header="Content-Type: application/json" --post-data="$${registration}" "http://$${hub}:10000/" | grep -q \'"status":"success"\''
const yaml = `services:
  hub-a:
    environment:
      SIGNING_PRIVKEY_HEX: ${JSON.stringify(pair[0].privateKey)}
  hub-b:
    environment:
      SIGNING_PRIVKEY_HEX: ${JSON.stringify(pair[1].privateKey)}
  hub-federation-init:
    command:
      - |
        for hub in hub-a hub-b; do
          for registration in \\
            '${registrations[0]}' \\
            '${registrations[1]}'; do
            ${register}
          done
        done
`
fs.writeFileSync(output, yaml, { mode: 0o600 })
NODE
        set -- "$@" -f "$override"
    fi
    docker compose "$@" up -d --wait
}

case "$phase" in
    up)
        # Clear the slot before filling it. setup-stack.sh mints a fresh random root
        # password into the stack's .env on every boot, but MariaDB honours
        # MARIADB_ROOT_PASSWORD only while the datadir is empty. So a db-data volume that
        # outlives its stack leaves the datadir on the OLD password, db-init's one client
        # call is refused with ERROR 1045, and the whole `up` dies. Two things leave one
        # behind: a lane killed before it reaches the down phase (a machine reboot did
        # exactly this on 2026-09-18), and a `down -v` that skips a volume another
        # container still holds ("Resource is still in use"). Booting over a survivor is
        # not recoverable downstream, so `up` owns the cleanup rather than trusting the
        # previous `down` to have finished.
        if [ -f "${stack_dir}/compose.yml" ]; then
            docker compose -p "$project" -f "${stack_dir}/compose.yml" down -v --remove-orphans >&2 || true
        fi
        # `down -v` is best effort, so sweep by project label and retry: a volume is
        # released only once the last container holding it is actually gone.
        attempt=0
        while [ "$attempt" -lt 10 ]; do
            leftover_containers=$(docker ps -aq --filter "label=com.docker.compose.project=${project}")
            if [ -n "$leftover_containers" ]; then
                # Unquoted on purpose: this is a whitespace-separated id list, and the
                # -n guard above is what keeps the command from running with no argument.
                docker rm -f $leftover_containers >&2 || true
            fi
            leftover_volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=${project}")
            if [ -z "$leftover_volumes" ]; then
                break
            fi
            docker volume rm $leftover_volumes >&2 || true
            attempt=$((attempt + 1))
            sleep 2
        done
        # Fail loudly rather than boot onto a stale datadir: a silent pass here becomes an
        # ERROR 1045 forty seconds later that reads like a rail capacity problem.
        leftover_volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=${project}")
        if [ -n "$leftover_volumes" ]; then
            printf 'stack slot %s still holds volumes after cleanup; refusing to boot over them\n' "$project" >&2
            exit 1
        fi
        case "${RAIL_STACK_KIND:-}" in
            '') setup_default_stack ;;
            hub-failover) setup_hub_failover ;;
            *) printf 'unknown RAIL_STACK_KIND: %s\n' "$RAIL_STACK_KIND" >&2; exit 2 ;;
        esac
        if is_mixed_leg; then
            "$node_bin" "${repo_root}/bin/prepare-bf6-mixed-hub.js" create \
                --workspace "$stack_dir" --stack "$stack" --build-hub "$build_hub"
        fi
        if is_row_root_roll_leg; then
            "$node_bin" "${repo_root}/bin/prepare-bf6-mixed-hub.js" create \
                --workspace "$stack_dir" --stack "${stack}-root-old" --build-hub "$build_hub" --ref "$row_root_old_ref"
            if [ -n "$row_root_new_ref" ]; then
                "$node_bin" "${repo_root}/bin/prepare-bf6-mixed-hub.js" create \
                    --workspace "$stack_dir" --stack "${stack}-root-new" --build-hub "$build_hub" --ref "$row_root_new_ref"
            fi
        fi
        ;;
    ready)
        set -a
        . "${stack_dir}/.env"
        set +a
        export BTC_INDEXER_API_PORT=$INDEXER_HOST_PORT
        export BTC_INDEXER_DB_NAME=XChain_BTC_Regtest_Indexer
        export LTC_INDEXER_API_PORT=$LTC_INDEXER_HOST_PORT
        export LTC_INDEXER_DB_NAME=XChain_LTC_Regtest_Indexer
        export DOGE_INDEXER_API_PORT=$DOGE_INDEXER_HOST_PORT
        export DOGE_INDEXER_DB_NAME=XChain_DOGE_Regtest_Indexer
        export BTC_REGTEST_MINER_API_PORT=$MINER_HOST_PORT
        export LTC_REGTEST_MINER_API_PORT=$LTC_MINER_HOST_PORT
        export DOGE_REGTEST_MINER_API_PORT=$DOGE_MINER_HOST_PORT
        "$node_bin" "${repo_root}/bin/wait-attest-mirror-stack.js"
        ;;
    seed)
        "${ATTEST_MIRROR_STACK_ROOT}/run-leg.sh" "${stack}-seed" "$number" "$venue_base" \
            test/tools/reseed_attestation_roster.test.js \
            EXPLORER_API_PORT="${ATTEST_MIRROR_EXPLORER_PORT:-46599}" E2E_STAKE_TEARDOWN=off
        ;;
    run)
        if is_mixed_leg; then
            "${ATTEST_MIRROR_STACK_ROOT}/run-leg.sh" "$stack" "$number" "$venue_base" "$leg" \
                EXPLORER_API_PORT="${ATTEST_MIRROR_EXPLORER_PORT:-46599}" E2E_STAKE_TEARDOWN=off \
                BF6_MIXED_HUB_ROOT="$mixed_root"
        elif is_row_root_roll_leg; then
            new_hub_root=
            if [ -n "$row_root_new_ref" ]; then
                new_hub_root="${mixed_root}-root-new"
            fi
            "${ATTEST_MIRROR_STACK_ROOT}/run-leg.sh" "$stack" "$number" "$venue_base" "$leg" \
                EXPLORER_API_PORT="${ATTEST_MIRROR_EXPLORER_PORT:-46599}" E2E_STAKE_TEARDOWN=off \
                ROOT_ROLL_OLD_HUB_ROOT="${mixed_root}-root-old" ROOT_ROLL_NEW_HUB_ROOT="$new_hub_root" \
                ROOT_ROLL_FLUSH_OLD_QUORUM="${ROOT_ROLL_FLUSH_OLD_QUORUM:-}"
        else
            "${ATTEST_MIRROR_STACK_ROOT}/run-leg.sh" "$stack" "$number" "$venue_base" "$leg" \
                EXPLORER_API_PORT="${ATTEST_MIRROR_EXPLORER_PORT:-46599}" E2E_STAKE_TEARDOWN=off
        fi
        ;;
    down)
        down_status=0
        if [ -f "${stack_dir}/compose.yml" ]; then
            docker compose -p "$project" -f "${stack_dir}/compose.yml" down -v || down_status=$?
        fi
        if is_mixed_leg; then
            "$node_bin" "${repo_root}/bin/prepare-bf6-mixed-hub.js" remove \
                --workspace "$stack_dir" --stack "$stack" || down_status=$?
        fi
        if is_row_root_roll_leg; then
            for tree in root-old root-new; do
                "$node_bin" "${repo_root}/bin/prepare-bf6-mixed-hub.js" remove \
                    --workspace "$stack_dir" --stack "${stack}-${tree}" || down_status=$?
            done
        fi
        test -z "$(docker ps -aq --filter "label=com.docker.compose.project=${project}")" || down_status=$?
        test -z "$(docker volume ls -q --filter "label=com.docker.compose.project=${project}")" || down_status=$?
        test -z "$(docker network ls -q --filter "label=com.docker.compose.project=${project}")" || down_status=$?
        exit "$down_status"
        ;;
    *)
        printf 'unknown driver phase: %s\n' "$phase" >&2
        exit 2
        ;;
esac
