#!/usr/bin/env bash
set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'secret-scan: %s\n' "$*" >&2; exit 1; }

[ "$#" -eq 0 ] || die "this scanner takes no arguments"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)" ||
  die "cannot find the repository root"
POSTURE=public
PATTERN='(^|[^[:alnum:]_])S[A-Z2-7]{55}([^[:alnum:]_]|$)|op://|sk-or-|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|auth\.stratos\.talk|pm-gateway|PM_AGENT_'

is_allowed_markdown_line() {
  local file="$1" line="$2"
  [[ "$file" = *.md ]] || return 1
  [[ "$line" =~ \#[[:space:]]*secret-scan-allow[[:space:]]*$ ]] && return 0
  # Backticks are literal Markdown delimiters, not command substitutions.
  # shellcheck disable=SC2016
  case "$line" in
    *'`op://`'* | *'`sk-or-`'* | *'`auth.stratos.talk`'* | *'`pm-gateway`'* | *'`PM_AGENT_`'* | *'`-----BEGIN PRIVATE KEY-----`'*)
      return 0
      ;;
  esac
  return 1
}

FILE_LIST="$(mktemp)" || die "cannot create temporary file list"
MATCHES="$(mktemp)" || {
  rm -f -- "$FILE_LIST"
  die "cannot create temporary match file"
}
LINK_CONTENT="$(mktemp)" || {
  rm -f -- "$FILE_LIST" "$MATCHES"
  die "cannot create temporary link file"
}
trap 'rm -f -- "$FILE_LIST" "$MATCHES" "$LINK_CONTENT"' EXIT

git -C "$ROOT" ls-files -z --cached --others --exclude-standard > "$FILE_LIST" ||
  die "cannot enumerate repository files"
mapfile -d '' -t FILES < "$FILE_LIST"
declare -A SEEN=()
hits=0

say "secret-scan: posture=$POSTURE files=${#FILES[@]}"
for file in "${FILES[@]}"; do
  [ "$file" = "scripts/secret-scan.sh" ] && continue
  path="$ROOT/$file"
  if [ -L "$path" ]; then
    readlink -- "$path" > "$LINK_CONTENT" || die "cannot read link: $file"
    scan_path="$LINK_CONTENT"
  elif [ -f "$path" ]; then
    scan_path="$path"
  else
    die "cannot scan non-regular file: $file"
  fi

  if LC_ALL=C grep -anE -- "$PATTERN" "$scan_path" > "$MATCHES"; then
    :
  else
    status=$?
    [ "$status" -eq 1 ] || die "cannot scan file: $file"
    continue
  fi

  while IFS= read -r match; do
    line_number="${match%%:*}"
    line="${match#*:}"
    is_allowed_markdown_line "$file" "$line" && continue
    key="$file:$line_number"
    [ -n "${SEEN[$key]:-}" ] && continue
    SEEN[$key]=1
    printf '%s\n' "$key" >&2
    hits=$((hits + 1))
  done < "$MATCHES"
done

if [ "$hits" -gt 0 ]; then
  printf 'secret-scan: FAILED with %d finding(s)\n' "$hits" >&2
  exit 1
fi

say "secret-scan: clean"
