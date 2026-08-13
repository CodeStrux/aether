#!/usr/bin/env bash
set -euo pipefail

say() { printf '==> %s\n' "$*"; }
die() { printf 'dev-stack: %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)" ||
  die "cannot find the repository root"
COMPOSE="$ROOT/scripts/compose.sh"

load_local_testnet_signers() {
  local keys_file="$ROOT/e2e/.testnet-keys.env"
  local channels fee upto
  [ -f "$keys_file" ] || return 0
  [ ! -L "$keys_file" ] || die "refusing symlinked testnet key file"
  [ "$(stat -c '%a' "$keys_file")" = "600" ] ||
    die "e2e/.testnet-keys.env permissions must be 0600"
  grep -Eqv '^(CLIENT|SERVER|SPARE|FACILITATOR)_STELLAR_(PRIVATE_KEY|ADDRESS)=[A-Za-z0-9]+$|^CLIENT_(EVM|SVM)_PRIVATE_KEY=[A-Za-z0-9]+$|^STELLAR_TESTNET_(CHANNEL_SECRETS|CHANNEL_ADDRESSES)=[A-Za-z0-9,]+$|^STELLAR_TESTNET_(FEE|UPTO_SPENDER)_(SECRET|ADDRESS)=[A-Za-z0-9]+$|^PLAY_(ISSUER_PRIVATE_KEY|ISSUER_ADDRESS|SAC_CONTRACT)=[A-Za-z0-9]+$|^$' "$keys_file" &&
    die "refusing unexpected testnet key-file syntax"
  channels="$(awk -F= '$1 == "STELLAR_TESTNET_CHANNEL_SECRETS" { print substr($0, index($0, "=") + 1) }' "$keys_file")"
  fee="$(awk -F= '$1 == "STELLAR_TESTNET_FEE_SECRET" { print substr($0, index($0, "=") + 1) }' "$keys_file")"
  upto="$(awk -F= '$1 == "STELLAR_TESTNET_UPTO_SPENDER_SECRET" { print substr($0, index($0, "=") + 1) }' "$keys_file")"
  [ -n "$upto" ] || upto="$(awk -F= '$1 == "FACILITATOR_STELLAR_PRIVATE_KEY" { print substr($0, index($0, "=") + 1) }' "$keys_file")"
  [ -n "$channels" ] || die "testnet key file has no channel secrets"
  export STELLAR_TESTNET_CHANNEL_SECRETS="${STELLAR_TESTNET_CHANNEL_SECRETS:-$channels}"
  export STELLAR_TESTNET_FEE_SECRET="${STELLAR_TESTNET_FEE_SECRET:-$fee}"
  export STELLAR_TESTNET_UPTO_SPENDER_SECRET="${STELLAR_TESTNET_UPTO_SPENDER_SECRET:-$upto}"
  export UPTO_ENABLED_NETWORKS="${UPTO_ENABLED_NETWORKS:-testnet}"
}

wait_for_postgres() {
  say "waiting for PostgreSQL"
  for _ in $(seq 1 60); do
    if "$COMPOSE" exec -T postgres pg_isready -U aether -d aether >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "PostgreSQL did not become healthy within 60 seconds"
}

wait_for_facilitator() {
  local health
  say "waiting for facilitator"
  for _ in $(seq 1 60); do
    if health="$(curl -fsS http://127.0.0.1:8402/health 2>/dev/null)" &&
      printf '%s' "$health" | grep -q '"status":"ok"' &&
      printf '%s' "$health" | grep -q '"db":"ok"'; then
      say "facilitator health: $health"
      return 0
    fi
    sleep 1
  done
  "$COMPOSE" logs --no-color facilitator >&2 || true
  die "facilitator did not become healthy within 60 seconds"
}

wait_for_mcp() {
  local health
  say "waiting for hosted MCP discovery server"
  for _ in $(seq 1 60); do
    if health="$(curl -fsS http://127.0.0.1:8403/health 2>/dev/null)" &&
      printf '%s' "$health" | grep -q '"status":"ok"'; then
      say "mcp health: $health"
      return 0
    fi
    sleep 1
  done
  "$COMPOSE" logs --no-color mcp >&2 || true
  die "MCP server did not become healthy within 60 seconds"
}

case "${1:-up}" in
  up)
    command -v npm >/dev/null 2>&1 || die "npm is required"
    command -v curl >/dev/null 2>&1 || die "curl is required"
    # Load only facilitator signing authority from the ignored, strictly
    # parsed f01 key file. Buyer, seller, and issuer secrets never enter the
    # Compose environment.
    load_local_testnet_signers
    say "building and starting local services"
    "$COMPOSE" up -d --build
    # Compose has already interpolated the signer environment. Do not pass
    # private keys to unrelated host-side npm/build/migration processes.
    unset STELLAR_TESTNET_CHANNEL_SECRETS STELLAR_TESTNET_FEE_SECRET
    unset STELLAR_TESTNET_UPTO_SPENDER_SECRET UPTO_ENABLED_NETWORKS
    unset STELLAR_PUBNET_CHANNEL_SECRETS STELLAR_PUBNET_FEE_SECRET
    unset STELLAR_PUBNET_UPTO_SPENDER_SECRET
    wait_for_postgres
    say "installing facilitator dependencies"
    (cd "$ROOT/facilitator" && npm ci --ignore-scripts)
    say "building and applying migrations"
    (
      cd "$ROOT/facilitator"
      npm run --silent build
      DATABASE_URL=postgres://aether:aether-local@127.0.0.1:5434/aether \
        npm run --silent migrate
    )
    wait_for_facilitator
    wait_for_mcp
    say "stack is up: facilitator http://127.0.0.1:8402; MCP http://127.0.0.1:8403/mcp"
    ;;
  down)
    say "stopping local services and removing local data"
    "$COMPOSE" down -v
    ;;
  *)
    die "unknown command: $1 (expected up or down)"
    ;;
esac
