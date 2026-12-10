#!/usr/bin/env bash

# Bridges legacy AF_* / AURA_FROG_* variables onto their ARCHON_* names (v4 rebrand).
. "$(dirname "${BASH_SOURCE[0]}")/../lib/env-compat.sh"

# Mark an ACTIVE T4 task done. The counterpart of next-task.sh's claim: same
# dispatch lock, same checkpoint + regression rollback, same history shape.
#
# Caller today: scripts/plans/parallel-batch.cjs --collect, after a member's
# branch merged and its test command passed. Only `active` tasks complete —
# a planned task was never claimed, and a done/frozen/discarded one is not
# this script's to change.
#
# Usage:
#   complete-task.sh <TASK-ID> [--plans-dir <path>]
#
# Exit codes:
#   0 done — prints "TASK-NNNNN\tdone"
#   1 could not acquire dispatch lock
#   2 task not found, or not in status active
#   4 validation regressed (task file restored)
#   5 bad input

set -euo pipefail

SCRIPT_DIR=$(dirname "$0")
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/_lib.sh"

PLANS_DIR=""
TASK_ID=""
while [ $# -gt 0 ]; do
    case "$1" in
        --plans-dir) PLANS_DIR="$2"; shift 2 ;;
        --plans-dir=*) PLANS_DIR="${1#--plans-dir=}"; shift ;;
        -*) echo "unknown arg: $1" >&2; exit 5 ;;
        *) [ -z "$TASK_ID" ] || { echo "one task id only" >&2; exit 5; }; TASK_ID="$1"; shift ;;
    esac
done
[ -n "$TASK_ID" ] || { echo "usage: complete-task.sh <TASK-ID> [--plans-dir <path>]" >&2; exit 5; }

PLANS_DIR=$(plans_dir "$PLANS_DIR")
TASK_FILE=$(resolve_file "$PLANS_DIR" "$TASK_ID") || { echo "task not found: ${TASK_ID}" >&2; exit 2; }

complete_locked() {
    local tier status
    tier=$(get_field "$TASK_FILE" "tier")
    [ "$tier" = "4" ] || { echo "${TASK_ID} is tier ${tier}, not a T4 task" >&2; return 2; }
    status=$(get_field "$TASK_FILE" "status")
    if [ "$status" != "active" ]; then
        echo "${TASK_ID} status=${status} — only an active task can complete" >&2
        return 2
    fi

    local violations_before ckpt now new_rev
    violations_before=$(tree_violation_count "$PLANS_DIR")
    ckpt=$(save_checkpoint "$PLANS_DIR" "$TASK_ID" "$TASK_FILE")
    now=$(now_utc)
    set_field "$TASK_FILE" "status" "done"
    set_field "$TASK_FILE" "completed_at" "$now"
    new_rev=$(bump_revision "$TASK_FILE")

    if ! require_no_regression "$PLANS_DIR" "$violations_before"; then
        if [ -s "$ckpt" ]; then
            local body
            body=$(grep -oE '"node_state_before_b64":[[:space:]]*"[^"]*"' "$ckpt" | sed 's/.*"\([^"]*\)"$/\1/')
            echo "$body" | base64 -d > "$TASK_FILE"
        fi
        echo "restored ${TASK_ID}" >&2
        return 4
    fi

    # A done task must not stay the session's active task: the post-execute
    # hooks would keep recording tool calls against it.
    if [ "$(read_active_field "$PLANS_DIR" "task" 2>/dev/null || true)" = "$TASK_ID" ]; then
        set_active_field "$PLANS_DIR" "task" "-"
    fi

    # The id is caller input: escape it, or an id holding `"` forges fields.
    append_history "$PLANS_DIR" "{\"ts\":\"${now}\",\"verb\":\"complete\",\"target\":\"$(_json_escape "$TASK_ID")\",\"checkpoint\":\"$(_json_escape "$ckpt")\",\"revision\":${new_rev}}"
    printf '%s\tdone\n' "$TASK_ID"
}

with_lock "${PLANS_DIR}/.dispatch.lock" complete_locked || exit $?
