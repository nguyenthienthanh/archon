#!/usr/bin/env bash
# Sourced, not executed. The one shell implementation of "which directory is the
# project root"; shell twin of hooks/lib/hook-runtime.cjs#findProjectRoot — the
# two must agree (scripts/__tests__/shared-shell-libs.test.cjs checks both).
#
#   find_project_root [start]
#     1. $ARCHON_PROJECT_ROOT when set
#     2. walk up from start (default $PWD) to the first dir holding .claude/ or .git/
#     3. start itself

find_project_root() {
    if [ -n "${ARCHON_PROJECT_ROOT:-}" ]; then echo "$ARCHON_PROJECT_ROOT"; return; fi
    local start="${1:-$PWD}"
    local d="$start"
    while [ "$d" != "/" ] && [ -n "$d" ]; do
        if [ -d "$d/.claude" ] || [ -d "$d/.git" ]; then echo "$d"; return; fi
        d=$(dirname "$d")
    done
    echo "$start"
}
