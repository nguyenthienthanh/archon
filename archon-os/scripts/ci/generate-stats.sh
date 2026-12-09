#!/bin/bash
# Generate stats.json from actual repo data.
# Called by CI on every push to main; safe to run locally.
#
# What "always loaded" means here — and what it used to mean
# ----------------------------------------------------------
# Claude Code keeps in context, for a plugin, only the LISTING of its skills,
# agents and commands: each one's frontmatter name + description (plus
# when_to_use / argument-hint where present). Bodies are read on demand.
#
# This script used to report ~35K "always loaded" tokens by summing CLAUDE.md +
# every rules/core body + every agent body + the bodies of skills flagged
# `autoInvoke: true`. Claude Code loads none of those automatically (and
# `autoInvoke` is not a field it reads), so the number described a system that
# does not exist. It now measures the listing, and reports separately what a
# `/run` invocation makes the model read at each size.
#
# No `generated` timestamp is written: it changed on every run, so CI committed
# stats.json on every push to main even when nothing had changed.

set -e
BASE_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
OUTPUT="$BASE_DIR/stats.json"

# Carry the FULL version, prerelease suffix included. The old pattern stopped at
# [0-9]+\.[0-9]+\.[0-9]+, so stats.json reported "4.0.0" while the plugin was
# "4.0.0-alpha.2" — and every consumer that trusts stats.json then presents a
# prerelease as a finished version.
VERSION=$(grep -oE '"version":[[:space:]]*"[^"]+"' "$BASE_DIR/.claude-plugin/plugin.json" \
  | head -1 | sed -E 's/.*"version":[[:space:]]*"([^"]+)".*/\1/')
AGENTS=$(find "$BASE_DIR/agents" -maxdepth 1 -name '*.md' ! -name 'README.md' | wc -l | tr -d ' ')
SKILLS=$(find "$BASE_DIR/skills" -name 'SKILL.md' | wc -l | tr -d ' ')
RULES_CORE=$(find "$BASE_DIR/rules/core" -name '*.md' | wc -l | tr -d ' ')
RULES_AGENT=$(find "$BASE_DIR/rules/agent" -name '*.md' | wc -l | tr -d ' ')
RULES_WORKFLOW=$(find "$BASE_DIR/rules/workflow" -name '*.md' | wc -l | tr -d ' ')
RULES_TOTAL=$((RULES_CORE + RULES_AGENT + RULES_WORKFLOW))
COMMANDS=$(find "$BASE_DIR/commands" -name '*.md' ! -name 'README.md' | wc -l | tr -d ' ')
HOOKS=$(find "$BASE_DIR/hooks" -maxdepth 1 -name '*.cjs' | wc -l | tr -d ' ')
SCRIPTS=$(find "$BASE_DIR/scripts" -type f \( -name '*.sh' -o -name '*.cjs' \) | wc -l | tr -d ' ')

# Anything Claude Code would register as an agent or a command: every .md under
# agents/ (recursively) and commands/. A README or a reference file parked there
# becomes a phantom agent with all tools, so the count must equal AGENTS/COMMANDS.
REGISTERED_AGENT_FILES=$(find "$BASE_DIR/agents" -name '*.md' | wc -l | tr -d ' ')
REGISTERED_COMMAND_FILES=$(find "$BASE_DIR/commands" -name '*.md' | wc -l | tr -d ' ')

# MCP servers: total entries in .mcp.json vs enabled (not disabled). Use 0 as
# fallback if .mcp.json isn't grep-able (jq would be cleaner but plugin is
# zero-dep — grep on the canonical 2-space-indent JSON is reliable enough).
MCP_TOTAL=$(grep -cE '^    "[a-z][a-z0-9_-]*":' "$BASE_DIR/.mcp.json" 2>/dev/null | tr -d ' ')
MCP_DISABLED=$(grep -c '"disabled": *true' "$BASE_DIR/.mcp.json" 2>/dev/null | tr -d ' ')
[ -z "$MCP_TOTAL" ] && MCP_TOTAL=8
[ -z "$MCP_DISABLED" ] && MCP_DISABLED=2
MCP_ENABLED=$((MCP_TOTAL - MCP_DISABLED))

# ---------------------------------------------------------------------------
# Always in context: the listing (frontmatter name + description [+ hints]).
# ---------------------------------------------------------------------------

# Characters of the listing fields in one file's frontmatter. A file without
# frontmatter contributes its name only (Claude Code lists it with a generic
# description), which is passed in as $2.
listing_chars() {
  awk -v fallback="$2" '
    NR == 1 && /^---[[:space:]]*$/ { fm = 1; next }
    NR == 1 { exit }
    fm && /^---[[:space:]]*$/ { exit }
    fm && /^(name|description|when_to_use|argument-hint):/ {
      line = $0
      sub(/^[a-z_-]+:[[:space:]]*/, "", line)
      gsub(/^"|"$/, "", line)
      n += length(line)
      if ($0 ~ /^name:/) named = 1
    }
    END { if (!named) n += length(fallback); print n + 0 }
  ' "$1"
}

sum_listing() {  # $1 = find expression root, rest = find args
  local total=0 f name
  while IFS= read -r f; do
    name=$(basename "$f" .md)
    [ "$name" = "SKILL" ] && name=$(basename "$(dirname "$f")")
    total=$((total + $(listing_chars "$f" "$name")))
  done < <(find "$@" | sort)
  echo "$total"
}

SKILL_FM_CHARS=$(sum_listing "$BASE_DIR/skills" -name 'SKILL.md')
AGENT_FM_CHARS=$(sum_listing "$BASE_DIR/agents" -name '*.md')
COMMAND_FM_CHARS=$(sum_listing "$BASE_DIR/commands" -name '*.md')
ALWAYS_CHARS=$((SKILL_FM_CHARS + AGENT_FM_CHARS + COMMAND_FM_CHARS))
ALWAYS_TOKENS=$((ALWAYS_CHARS / 4))
ALWAYS_ENTRIES=$((SKILLS + REGISTERED_AGENT_FILES + REGISTERED_COMMAND_FILES))

# Everything the model COULD be told to read (bodies), for the savings ratio.
ALL_CHARS=$(find "$BASE_DIR/rules" "$BASE_DIR/agents" "$BASE_DIR/skills" "$BASE_DIR/commands" \
  -name '*.md' ! -name 'README.md' -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
ALL_CHARS=$((ALL_CHARS + $(wc -c < "$BASE_DIR/AGENTS.md" | tr -d ' ')))
if [ "$ALL_CHARS" -gt 0 ]; then
  SAVINGS=$(( (ALL_CHARS - ALWAYS_CHARS) * 100 / ALL_CHARS ))
else
  SAVINGS=0
fi
OVERHEAD=$((ALWAYS_TOKENS * 100 / 200000))

# ---------------------------------------------------------------------------
# Cost of one /run invocation: the files the command tells the model to read.
# Lists mirror commands/run.md §1 and skills/run-orchestrator/{SKILL,flows/*}.
# A listed file that no longer exists is a hard failure — a silently shrinking
# sum is how the old number went wrong.
# ---------------------------------------------------------------------------
RUN_QUICK="commands/run.md"
RUN_STANDARD="$RUN_QUICK skills/run-orchestrator/SKILL.md skills/run-orchestrator/flows/standard.md skills/agent-detector/SKILL.md"
RUN_DEEP="$RUN_QUICK skills/run-orchestrator/SKILL.md skills/run-orchestrator/flows/deep.md skills/agent-detector/SKILL.md rules/workflow/workflow-deliverables.md rules/core/prompt-validation.md rules/workflow/requirement-challenger.md"

run_chars() {
  local total=0 rel
  for rel in "$@"; do
    if [ ! -f "$BASE_DIR/$rel" ]; then
      echo "generate-stats: /run cost list names a missing file: $rel" >&2
      exit 1
    fi
    total=$((total + $(wc -c < "$BASE_DIR/$rel" | tr -d ' ')))
  done
  echo "$total"
}
# shellcheck disable=SC2086
RUN_QUICK_CHARS=$(run_chars $RUN_QUICK)
# shellcheck disable=SC2086
RUN_STANDARD_CHARS=$(run_chars $RUN_STANDARD)
# shellcheck disable=SC2086
RUN_DEEP_CHARS=$(run_chars $RUN_DEEP)

# CJS/MD/SH lines
CJS_LINES=$(find "$BASE_DIR/" -name '*.cjs' -exec cat {} + 2>/dev/null | wc -l | tr -d ' ')
MD_LINES=$(find "$BASE_DIR/" -name '*.md' -exec cat {} + 2>/dev/null | wc -l | tr -d ' ')
SH_LINES=$(find "$BASE_DIR/" -name '*.sh' -exec cat {} + 2>/dev/null | wc -l | tr -d ' ')
TOTAL_FILES=$(find "$BASE_DIR/" -type f | wc -l | tr -d ' ')

cat > "$OUTPUT" << EOF
{
  "version": "$VERSION",
  "components": {
    "agents": $AGENTS,
    "skills": { "total": $SKILLS },
    "rules": { "total": $RULES_TOTAL, "core": $RULES_CORE, "agent": $RULES_AGENT, "workflow": $RULES_WORKFLOW },
    "commands": $COMMANDS,
    "hooks": $HOOKS,
    "mcpServers": { "total": $MCP_TOTAL, "enabled": $MCP_ENABLED },
    "scripts": $SCRIPTS,
    "registeredAgentFiles": $REGISTERED_AGENT_FILES,
    "registeredCommandFiles": $REGISTERED_COMMAND_FILES
  },
  "performance": {
    "alwaysLoaded": "frontmatter name + description of skills, agents and commands (chars / 4)",
    "alwaysLoadedLines": $ALWAYS_ENTRIES,
    "alwaysLoadedChars": $ALWAYS_CHARS,
    "alwaysLoadedTokens": $ALWAYS_TOKENS,
    "frontmatterChars": { "skills": $SKILL_FM_CHARS, "agents": $AGENT_FM_CHARS, "commands": $COMMAND_FM_CHARS },
    "savingsPercent": $SAVINGS,
    "overheadPercent": $OVERHEAD,
    "runCost": {
      "quick": { "chars": $RUN_QUICK_CHARS, "tokens": $((RUN_QUICK_CHARS / 4)) },
      "standard": { "chars": $RUN_STANDARD_CHARS, "tokens": $((RUN_STANDARD_CHARS / 4)) },
      "deep": { "chars": $RUN_DEEP_CHARS, "tokens": $((RUN_DEEP_CHARS / 4)) }
    }
  },
  "codebase": {
    "cjsLines": $CJS_LINES,
    "mdLines": $MD_LINES,
    "shLines": $SH_LINES,
    "totalFiles": $TOTAL_FILES
  }
}
EOF

echo "✅ Generated $OUTPUT (v$VERSION)"
