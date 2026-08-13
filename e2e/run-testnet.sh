#!/usr/bin/env bash
set -euo pipefail

say() { printf '==> %s\n' "$*"; }
die() {
  printf 'run-testnet: %s\n' "$*" | tee -a "$log_file" >&2
  exit 1
}

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  printf 'run-testnet: cannot find repository root\n' >&2
  exit 1
}
UPSTREAM="$ROOT/../reference/upstream-x402/e2e"
KEYS_FILE="$ROOT/e2e/.testnet-keys.env"
RESULTS="$ROOT/e2e/results"
mkdir -p "$RESULTS"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
result_date="$(date -u +%F)"
log_file="$RESULTS/${result_date}-testnet.log"
probe_log="$RESULTS/${result_date}-proxy-probe.log"
printf 'started_at: %s\n' "$timestamp" > "$log_file"

[ -d "$UPSTREAM" ] || die "pinned upstream E2E checkout not found at $UPSTREAM"
[ "$(git -C "$UPSTREAM/.." rev-parse --short=7 HEAD)" = "c8247c4" ] || die "upstream checkout is not pinned at c8247c4"
[ -f "$KEYS_FILE" ] || die "run setup-testnet-accounts.ts first"
[ ! -L "$KEYS_FILE" ] || die "refusing symlinked key file"
[ "$(stat -c '%a' "$KEYS_FILE")" = "600" ] || die "key file permissions must be 0600"
grep -Eqv '^(CLIENT|SERVER|SPARE|FACILITATOR)_STELLAR_(PRIVATE_KEY|ADDRESS)=[A-Za-z0-9]+$|^CLIENT_(EVM|SVM)_PRIVATE_KEY=[A-Za-z0-9]+$|^STELLAR_TESTNET_(CHANNEL_SECRETS|CHANNEL_ADDRESSES)=[A-Za-z0-9,]+$|^STELLAR_TESTNET_(FEE|UPTO_SPENDER)_(SECRET|ADDRESS)=[A-Za-z0-9]+$|^PLAY_(ISSUER_PRIVATE_KEY|ISSUER_ADDRESS|SAC_CONTRACT)=[A-Za-z0-9]+$|^$' "$KEYS_FILE" && die "refusing unexpected key-file syntax"

# The file is generated locally by setup-testnet-accounts.ts after strict parsing,
# has no shell syntax beyond alphanumeric KEY=value lines, and is mode 0600.
set -a
# shellcheck disable=SC1090
. "$KEYS_FILE"
set +a

git -C "$UPSTREAM" diff --quiet || die "pinned upstream has tracked working-tree edits"
git -C "$UPSTREAM" diff --cached --quiet || die "pinned upstream has staged edits"

bootstrap_status=0
set +e
node --experimental-strip-types "$ROOT/e2e/setup-testnet-accounts.ts"
bootstrap_status=$?
set -e
if [ "$bootstrap_status" -ne 0 ] && [ "$bootstrap_status" -ne 2 ]; then
  exit "$bootstrap_status"
fi

cleanup() {
  "$ROOT/scripts/dev-stack.sh" down >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

say "starting local facilitator stack"
"$ROOT/scripts/dev-stack.sh" up
# Only our facilitator container receives channel and fee signing authority.
# Do not leak those keys into the upstream harness or its child components.
unset STELLAR_TESTNET_CHANNEL_SECRETS STELLAR_TESTNET_FEE_SECRET
"$ROOT/e2e/install-upstream-proxy.sh"
say "discovered external facilitator name: x402-stellar-facilitator"

if [ ! -d "$UPSTREAM/node_modules" ]; then
  say "installing upstream E2E dependencies"
  (cd "$UPSTREAM" && corepack pnpm install)
fi
if [ ! -f "$UPSTREAM/node_modules/.x402f-setup-complete" ]; then
  # setup.sh builds every language's components and hard-fails on machines without Go/uv.
  # The Stellar family is TypeScript-only and its components run via tsx with no build; the
  # two build-requiring pieces are the workspace SDK dists and the next server. Build exactly
  # those and tolerate setup.sh's per-component failures elsewhere.
  (cd "$UPSTREAM/../typescript" && corepack pnpm install && corepack pnpm build)
  (cd "$UPSTREAM/servers/typescript/http/next" && corepack pnpm build)
  touch "$UPSTREAM/node_modules/.x402f-setup-complete"
fi

probe_pid=""
probe_reached=0

cleanup_probe() {
  if [ -n "$probe_pid" ]; then
    kill "$probe_pid" >/dev/null 2>&1 || true
    wait "$probe_pid" 2>/dev/null || true
  fi
}

say "probing proxy-to-facilitator forwarding"
PORT=8411 X402F_BASE_URL=http://127.0.0.1:8402 node --experimental-strip-types "$ROOT/e2e/proxy/index.ts" >"$probe_log" 2>&1 &
probe_pid=$!
for _ in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8411/health >/dev/null 2>&1; then
    probe_reached=1
    break
  fi
  sleep 0.25
done
cleanup_probe
probe_pid=""

selector=(corepack pnpm test --testnet --families=stellar --facilitators=x402-stellar-facilitator -v)
printf 'selector: %q ' "${selector[@]}" | tee -a "$log_file"
printf '\nbootstrap_status: %s\nproxy_probe_reached: %s\n' "$bootstrap_status" "$probe_reached" | tee -a "$log_file"

set +e
(cd "$UPSTREAM" && "${selector[@]}") 2>&1 | tee -a "$log_file"
suite_status=${PIPESTATUS[0]}
set -e

hashes="$(grep -Ei '(transaction|txHash|settled)[^[:cntrl:]]{0,100}[0-9a-f]{64}' "$log_file" | grep -Eio '[0-9a-f]{64}' | sort -u || true)"
confirmed_hashes=""
if [ "$suite_status" -eq 0 ] && [ -n "$hashes" ]; then
  rpc_url="${STELLAR_TESTNET_RPC_URL:-https://soroban-testnet.stellar.org}"
  while IFS= read -r hash; do
    rpc_result="$(curl -fsS "$rpc_url" \
      -H 'content-type: application/json' \
      --data "{\"jsonrpc\":\"2.0\",\"id\":\"evidence\",\"method\":\"getTransaction\",\"params\":{\"hash\":\"$hash\"}}" || true)"
    if printf '%s' "$rpc_result" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"SUCCESS"'; then
      confirmed_hashes="${confirmed_hashes}${confirmed_hashes:+$'\n'}${hash}"
    fi
  done <<< "$hashes"
fi

if [ -n "$confirmed_hashes" ]; then
  while IFS= read -r hash; do
    # Backticks below are literal Markdown delimiters.
    # shellcheck disable=SC2016
    printf '%s | stellar:testnet | exact | settled `%s` | `%s`\n' "$(date -u +%F)" "$hash" "$(basename "$log_file")" >> "$ROOT/docs/evidence.md"
  done <<< "$confirmed_hashes"
elif [ "$suite_status" -ne 0 ] && [ "$bootstrap_status" -eq 2 ] && [ "$probe_reached" -eq 1 ] && grep -Eq '"path":"/verify"[^[:cntrl:]]*"invalidReason":"insufficient_funds"' "$log_file" && ! grep -Eqi '(proxy[^[:cntrl:]]*(error|failed|unavailable)|wire[^[:cntrl:]]*(error|failed|invalid)|no (matching )?(facilitator|scenario)|facilitator[^[:cntrl:]]*(not found|unknown)|[2-9][[:space:]]+failed|failed[[:space:]]*:[[:space:]]*[2-9])' "$log_file"; then
  # Backticks below are literal Markdown delimiters.
  # shellcheck disable=SC2016
  printf '%s | stellar:testnet | exact | UNFUNDED PARTIAL: suite-discovered proxy reached our /verify, which returned `insufficient_funds`; no settlement claimed. | `%s`\n' "$(date -u +%F)" "$(basename "$log_file")" >> "$ROOT/docs/evidence.md"
fi

git -C "$UPSTREAM" diff --quiet || die "upstream gained tracked working-tree edits"
git -C "$UPSTREAM" diff --cached --quiet || die "upstream gained staged edits"

if [ "$suite_status" -ne 0 ]; then
  if grep -Eqi 'no (matching )?(facilitator|scenario)|facilitator[^[:cntrl:]]*(not found|unknown)' "$log_file"; then
    printf 'expected discovered facilitator selector: x402-stellar-facilitator\n' >&2
  fi
  exit "$suite_status"
fi
[ -n "$confirmed_hashes" ] || die "suite passed but no logged Stellar transaction hash was confirmed SUCCESS"
