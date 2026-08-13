#!/usr/bin/env bash
set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'license-check: %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)" ||
  die "cannot find the repository root"
DENIED='AGPL-1.0-only;AGPL-1.0-or-later;AGPL-3.0-only;AGPL-3.0-or-later;AGPL-3.0;AGPL-1.0;SSPL-1.0'
REPORT_FILE="$(mktemp)"
trap 'rm -f "$REPORT_FILE"' EXIT

for package_dir in facilitator mcp; do
  say "license-check: $package_dir"
  if ! (
    cd "$ROOT/$package_dir"
    npx --yes license-checker-rseidelsohn --production \
      --excludePrivatePackages --failOn "$DENIED" --json
  ) >"$REPORT_FILE"; then
    cat "$REPORT_FILE" >&2
    die "prohibited or unreadable license in $package_dir"
  fi

  node - "$REPORT_FILE" <<'NODE'
const { readFileSync } = require("node:fs");
const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const name of Object.keys(report).sort()) {
  const licenses = report[name].licenses ?? "UNKNOWN";
  console.log(`${name}: ${Array.isArray(licenses) ? licenses.join(", ") : licenses}`);
}
NODE
done
