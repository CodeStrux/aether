#!/usr/bin/env bash
set -euo pipefail

say() { printf '==> %s\n' "$*"; }
die() { printf 'install-upstream-proxy: %s\n' "$*" >&2; exit 1; }

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "cannot find repository root"
SOURCE="$ROOT/e2e/proxy"
UPSTREAM="$ROOT/../reference/upstream-x402/e2e"
TARGET="$UPSTREAM/facilitators/external-proxies/x402-stellar-facilitator"

[ -d "$UPSTREAM" ] || die "pinned upstream E2E checkout not found at $UPSTREAM"

mkdir -p "$TARGET"
install -m 0644 "$SOURCE/test.config.json" "$TARGET/test.config.json"
install -m 0644 "$SOURCE/index.ts" "$TARGET/index.ts"
install -m 0755 "$SOURCE/run.sh" "$TARGET/run.sh"
say "installed proxy at $TARGET"
