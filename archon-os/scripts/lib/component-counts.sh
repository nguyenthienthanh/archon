#!/usr/bin/env bash
# Sourced, not executed. The one place that defines how plugin components are
# counted; generate-stats.sh (writes stats.json) and validate-counts.sh (checks
# the docs against the tree) both source it, so they cannot disagree.
#
#   archon_count_components <plugin_dir>
#     Sets:
#       COUNT_AGENTS          agents/*.md, top level, minus README.md
#       COUNT_SKILLS          every skills/**/SKILL.md
#       COUNT_RULES           every rules/**/*.md minus README.md
#       COUNT_RULES_CORE      rules/core/**/*.md
#       COUNT_RULES_AGENT     rules/agent/**/*.md
#       COUNT_RULES_WORKFLOW  rules/workflow/**/*.md
#       COUNT_COMMANDS        commands/**/*.md minus README.md
#       COUNT_HOOKS           hooks/*.cjs, top level (hooks/lib/ is not a hook)
#       COUNT_REGISTERED_AGENT_FILES    every agents/**/*.md   (what Claude Code registers)
#       COUNT_REGISTERED_COMMAND_FILES  every commands/**/*.md (what Claude Code registers)

_archon_count() { find "$@" 2>/dev/null | wc -l | tr -d ' '; }

archon_count_components() {
    local base="$1"
    COUNT_AGENTS=$(_archon_count "$base/agents" -maxdepth 1 -name '*.md' ! -name 'README.md')
    COUNT_SKILLS=$(_archon_count "$base/skills" -name 'SKILL.md')
    COUNT_RULES=$(_archon_count "$base/rules" -name '*.md' ! -name 'README.md')
    COUNT_RULES_CORE=$(_archon_count "$base/rules/core" -name '*.md')
    COUNT_RULES_AGENT=$(_archon_count "$base/rules/agent" -name '*.md')
    COUNT_RULES_WORKFLOW=$(_archon_count "$base/rules/workflow" -name '*.md')
    COUNT_COMMANDS=$(_archon_count "$base/commands" -name '*.md' ! -name 'README.md')
    COUNT_HOOKS=$(_archon_count "$base/hooks" -maxdepth 1 -name '*.cjs')
    COUNT_REGISTERED_AGENT_FILES=$(_archon_count "$base/agents" -name '*.md')
    COUNT_REGISTERED_COMMAND_FILES=$(_archon_count "$base/commands" -name '*.md')
}
