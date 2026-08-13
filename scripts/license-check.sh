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
CHECKER_VERSION=4.4.2
NPM_CACHE="$(npm config get cache)"
CACHED_CHECKER="$(find "$NPM_CACHE/_npx" -type f \
  -path '*/node_modules/license-checker-rseidelsohn/bin/license-checker-rseidelsohn.js' \
  -print -quit 2>/dev/null || true)"
CHECKER=(npx --yes --package="license-checker-rseidelsohn@$CHECKER_VERSION" -- license-checker-rseidelsohn)
if [ -n "$CACHED_CHECKER" ]; then
  CHECKER_PACKAGE="$(dirname "$(dirname "$CACHED_CHECKER")")/package.json"
  cached_version="$(node -p "require(process.argv[1]).version" "$CHECKER_PACKAGE" 2>/dev/null || true)"
  if [ "$cached_version" = "$CHECKER_VERSION" ]; then
    # Reuse npx's exact pinned package when registry access is unavailable.
    # The package version is checked above; this is the same user-owned npm
    # cache npx would execute after a successful registry metadata lookup.
    CHECKER=(node "$CACHED_CHECKER")
  fi
fi

for package_dir in facilitator upto-stellar mcp seller-kit; do
  say "license-check: $package_dir"
  if ! (
    cd "$ROOT/$package_dir"
    "${CHECKER[@]}" --production \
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
