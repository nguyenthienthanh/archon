#!/usr/bin/env bash
# plugin-version.sh — the one shell reader of the plugin version.
#
# Source it, then call:   archon_plugin_version [plugin-dir]
# Prints the "version" of <plugin-dir>/.claude-plugin/plugin.json — the single
# source of truth — WITH its prerelease suffix (4.0.0-alpha.6, not 4.0.0).
# Prints nothing and returns 1 when the file or the field is missing.
#
# plugin-dir defaults to the directory this file's parent `scripts/` lives in.
#
# Why this exists: dashboard.sh hardcoded "3.7.0-rc.1", measure-performance.sh
# cut the version at MAJOR.MINOR.PATCH, and claude-md-update.sh scraped it from
# a file that no longer carries one. Three readers, three wrong answers.
#
# The pattern is the one scripts/ci/generate-stats.sh uses (plus optional
# whitespace before the colon). It is grep/sed only: no jq, no node, bash 3.2.

archon_plugin_version() {
  local dir="${1:-}"
  if [ -z "$dir" ]; then
    dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  fi
  local file="$dir/.claude-plugin/plugin.json"
  [ -f "$file" ] || return 1
  local v
  v=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$file" \
    | head -1 | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')
  [ -n "$v" ] || return 1
  printf '%s\n' "$v"
}
