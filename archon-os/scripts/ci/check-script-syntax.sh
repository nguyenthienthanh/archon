#!/usr/bin/env bash
# check-script-syntax.sh — CI gate: every shipped script must at least PARSE,
# and no shell script may use a construct that macOS's /bin/bash 3.2 lacks.
#
# Usage:
#   bash archon-os/scripts/ci/check-script-syntax.sh [dir ...]
#       dirs default to: archon-os/scripts scripts   (relative to the repo root)
#
# Three passes over the given dirs. The population comes from `find`, never a
# hand-kept list — a list is only right until the next file is added, and when
# it goes wrong it does not fail, it just stops looking.
#
#   1. bash -n        every *.sh, plus extensionless files with a bash/sh shebang
#   2. node --check   every *.cjs
#   3. bash-3.2 lint  mapfile / readarray / coproc / declare -A / ${v^^} ${v,,} /
#                     &>> / |& / ${a[-1]}  — none of these is a SYNTAX error, so
#                     pass 1 cannot see them; they fail at run time, and only on
#                     macOS. That is how `mapfile` in validate-plan-tree.sh
#                     shipped: CI is Linux, where it works.
#
# Why not just run this on a macOS runner: `bash -n` under 3.2 still accepts
# `mapfile` (a missing COMMAND, not bad grammar). Pass 3 is what catches it, on
# any OS.
#
# Exempt from pass 3 (and only pass 3), each with a reason. An exemption that no
# longer matches anything is itself a failure, so this list cannot rot.
#   scripts/conflicts/check-l2-syntactic.sh — `declare -A`. Owner decision
#       pending on whether the L2 check is kept at all; do not paper over it.
#
# Env:  SYNTAX_BASH=<path>  shell used for pass 1 (default: /bin/bash, else bash)
# Exit: 0 clean · 1 at least one failure · 2 usage error
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

BASH4_EXEMPT_SUFFIXES=(
  "scripts/conflicts/check-l2-syntactic.sh"
)

if [ "$#" -gt 0 ]; then
  ROOTS=("$@")
  EXPLICIT_ROOTS=1
else
  ROOTS=("$REPO_ROOT/archon-os/scripts" "$REPO_ROOT/scripts")
  EXPLICIT_ROOTS=0
fi
for r in "${ROOTS[@]}"; do
  [ -d "$r" ] || { echo "✗ not a directory: $r" >&2; exit 2; }
done

if [ -n "${SYNTAX_BASH:-}" ]; then
  BASH_BIN="$SYNTAX_BASH"
elif [ -x /bin/bash ]; then
  BASH_BIN=/bin/bash
else
  BASH_BIN="$(command -v bash)"
fi

FAIL=0
SH_COUNT=0
CJS_COUNT=0

is_shell_file() {
  case "${1##*/}" in          # basename: a dot in a parent dir is not an extension
    *.sh) return 0 ;;
    *.*) return 1 ;;
  esac
  # Extensionless (scripts/archon, scripts/af): decide by shebang.
  local first=""
  IFS= read -r first < "$1" 2>/dev/null || true
  case "$first" in
    '#!'*bash*|'#!'*/sh|'#!'*' sh') return 0 ;;
  esac
  return 1
}

is_bash4_exempt() {
  local s
  for s in "${BASH4_EXEMPT_SUFFIXES[@]}"; do
    case "$1" in *"$s") return 0 ;; esac
  done
  return 1
}

# One ERE per bash-4-only construct. Each is anchored tightly enough not to fire
# on look-alikes: `tr ';|&()'` is not `|&`, `${x%,}` is not `${x,}`.
BASH4_PATTERNS=(
  '(^|[;&|({[:space:]])(mapfile|readarray|coproc)([[:space:]]|$)'
  '(^|[;&|({[:space:]])(declare|local|typeset|readonly)[[:space:]]+-[A-Za-z]*A'
  '\$\{[A-Za-z_][A-Za-z0-9_]*(\[[^]]*\])?(\^\^?|,,?)\}'
  '&>[>]'
  '[[:space:]]\|&[[:space:]]'
  '\$\{[A-Za-z_][A-Za-z0-9_]*\[-[0-9]+\]'
)
# One grep per file (-e p1 -e p2 …) rather than one per pattern.
BASH4_GREP_ARGS=()
for pat in "${BASH4_PATTERNS[@]}"; do
  BASH4_GREP_ARGS+=(-e "$pat")
done

EXEMPT_USED=""

echo "→ bash -n  (${BASH_BIN}: $("$BASH_BIN" -c 'echo $BASH_VERSION' 2>/dev/null))"
while IFS= read -r f; do
  is_shell_file "$f" || continue
  SH_COUNT=$((SH_COUNT + 1))
  if ! err=$("$BASH_BIN" -n "$f" 2>&1); then
    echo "✗ syntax: $f"
    echo "$err" | sed 's/^/    /'
    FAIL=$((FAIL + 1))
  fi

  # Pass 3 — comment lines are skipped so a script may NAME a construct when
  # explaining why it avoids it.
  hits=$(grep -nE "${BASH4_GREP_ARGS[@]}" "$f" 2>/dev/null | grep -vE '^[0-9]+:[[:space:]]*#' || true)
  if [ -n "$hits" ]; then
    if is_bash4_exempt "$f"; then
      EXEMPT_USED="${EXEMPT_USED}${f}"$'\n'
    else
      echo "✗ bash 4+ construct (macOS /bin/bash is 3.2): $f"
      printf '%s\n' "$hits" | sed 's/^/    /'
      FAIL=$((FAIL + 1))
    fi
  fi
done < <(find "${ROOTS[@]}" -type f -not -path '*/node_modules/*' | LC_ALL=C sort)

echo "→ node --check"
while IFS= read -r f; do
  CJS_COUNT=$((CJS_COUNT + 1))
  if ! err=$(node --check "$f" 2>&1); then
    echo "✗ syntax: $f"
    echo "$err" | sed 's/^/    /'
    FAIL=$((FAIL + 1))
  fi
done < <(find "${ROOTS[@]}" -type f -name '*.cjs' -not -path '*/node_modules/*' | LC_ALL=C sort)

# An exemption must still be earning its place — but only when scanning the
# default roots; a caller pointing at some other directory has no such file.
if [ "$EXPLICIT_ROOTS" -eq 0 ]; then
  for s in "${BASH4_EXEMPT_SUFFIXES[@]}"; do
    case "$EXEMPT_USED" in
      *"$s"$'\n'*) echo "  (exempt from bash-3.2 lint: $s)" ;;
      *)
        echo "✗ stale exemption: '$s' no longer uses a bash 4+ construct (or is gone)."
        echo "    Remove it from BASH4_EXEMPT_SUFFIXES in $(basename "$0")."
        FAIL=$((FAIL + 1))
        ;;
    esac
  done
fi

# A gate that scanned nothing must not report green.
if [ "$SH_COUNT" -eq 0 ] && [ "$CJS_COUNT" -eq 0 ]; then
  echo "✗ no *.sh or *.cjs found under: ${ROOTS[*]} — refusing to report clean." >&2
  exit 1
fi

if [ "$FAIL" -gt 0 ]; then
  echo "✗ $FAIL failure(s) across $SH_COUNT shell + $CJS_COUNT cjs file(s)"
  exit 1
fi
echo "✓ $SH_COUNT shell + $CJS_COUNT cjs file(s) parse; no bash 4+ constructs"
