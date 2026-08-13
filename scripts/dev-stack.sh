#!/usr/bin/env bash
set -euo pipefail

say() { printf '==> %s\n' "$*"; }
die() { printf 'dev-stack: %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)" ||
  die "cannot find the repository root"
COMPOSE="$ROOT/scripts/compose.sh"

wait_for_postgres() {
  say "waiting for PostgreSQL"
  for _ in $(seq 1 60); do
    if "$COMPOSE" exec -T postgres pg_isready -U x402f -d x402f >/dev/null 2>&1; then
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

case "${1:-up}" in
  up)
    command -v npm >/dev/null 2>&1 || die "npm is required"
    command -v curl >/dev/null 2>&1 || die "curl is required"
    say "building and starting local services"
    "$COMPOSE" up -d --build
    # Compose has already interpolated the signer environment. Do not pass
    # private keys to unrelated host-side npm/build/migration processes.
    unset STELLAR_TESTNET_CHANNEL_SECRETS STELLAR_TESTNET_FEE_SECRET
    unset STELLAR_PUBNET_CHANNEL_SECRETS STELLAR_PUBNET_FEE_SECRET
    wait_for_postgres
    say "installing facilitator dependencies"
    (cd "$ROOT/facilitator" && npm ci --ignore-scripts)
    say "building and applying migrations"
    (
      cd "$ROOT/facilitator"
      npm run --silent build
      DATABASE_URL=postgres://x402f:x402f-local@127.0.0.1:5434/x402f \
        npm run --silent migrate
    )
    wait_for_facilitator
    say "stack is up: facilitator http://127.0.0.1:8402"
    ;;
  down)
    say "stopping local services and removing local data"
    "$COMPOSE" down -v
    ;;
  *)
    die "unknown command: $1 (expected up or down)"
    ;;
esac
