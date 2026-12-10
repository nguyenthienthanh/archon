#!/bin/bash
# Archon OS Performance Measurement — human-readable view of stats.json.
#
# Usage: bash archon-os/scripts/measure-performance.sh [plugin-dir]
#
# Every number comes from scripts/ci/generate-stats.sh, run into a scratch file
# so the committed stats.json is not touched. This script used to compute its
# own "always loaded" figure by summing CLAUDE.md + core rules + agent bodies +
# skills flagged `autoInvoke: true` — a field Claude Code does not read and no
# skill carries any more — and its own component counts. Two definitions of one
# number drift; now there is one (see the header of generate-stats.sh).

set -e
PLUGIN_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/archon-perf.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT
bash "$PLUGIN_DIR/scripts/ci/generate-stats.sh" "$TMP_DIR/stats.json" >/dev/null

echo "Archon OS Performance Report"
echo "================================"
echo "Date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"

node -e '
const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const c = s.components, p = s.performance, b = s.codebase;
const L = (...a) => console.log(...a);
L("Version: " + s.version);
L("");
L("📦 Always in context (" + p.alwaysLoaded + ")");
L("------------------------------------------------");
L("  Skills:     " + p.frontmatterChars.skills + " chars");
L("  Agents:     " + p.frontmatterChars.agents + " chars");
L("  Commands:   " + p.frontmatterChars.commands + " chars");
L("  ---");
L("  Always-loaded:       ~" + p.alwaysLoadedTokens + " tokens (" + p.alwaysLoadedChars + " chars, " + p.alwaysLoadedLines + " entries)");
L("  Savings vs all-loaded: " + p.savingsPercent + "%");
L("  Overhead ratio:      " + p.overheadPercent + "% of 200K context window");
L("");
L("🎯 /run cost (what a run makes the model read)");
L("----------------------------------------------");
for (const k of ["quick", "standard", "deep"]) L("  " + k.padEnd(10) + " ~" + p.runCost[k].tokens + " tokens");
L("");
L("📊 Component Inventory");
L("----------------------");
L("  Agents:     " + c.agents);
L("  Skills:     " + c.skills.total);
L("  Rules:      " + c.rules.total + " (" + c.rules.core + " core / " + c.rules.agent + " agent / " + c.rules.workflow + " workflow)");
L("  Commands:   " + c.commands);
L("  Hooks:      " + c.hooks);
L("  MCP:        " + c.mcpServers.total + " (" + c.mcpServers.enabled + " enabled)");
L("");
L("💻 Codebase");
L("-----------");
L("  CJS:          " + b.cjsLines + " lines");
L("  Markdown:     " + b.mdLines + " lines");
L("  Shell:        " + b.shLines + " lines");
L("  Total files:  " + b.totalFiles);
L("");
L("================================");
L("✅ Report complete");
' "$TMP_DIR/stats.json"
