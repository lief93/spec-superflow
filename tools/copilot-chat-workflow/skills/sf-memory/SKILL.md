---
name: sf-memory
description: "Claude-Code-style 5-timing layered project memory & path-scoped rule persistence (Zero Repo Pollution). Use whenever the user states, corrects, or asks to remember/list/remove a durable project convention (e.g., Confluence string sync scripts, read-only files, unit/UI/screenshot test mandates, CHANGELOG updates, UI tokens, or architecture norms)."
---

# Project Memory (`sf-memory` — Say Once, Enforced Forever)

All project memories are stored **outside** the business Git repository under `~/.agent-workflow/memory/projects/<project-slug>/` (plus optional shared team rules under `$AGENT_TEAM_MEMORY_DIR/projects/<project-slug>/` and global preferences under `~/.agent-workflow/memory/global/`).

Both **VS Code Copilot Chat** (`~/.copilot/hooks/workflow-guards.json`) and **OpenCode** (`~/.config/opencode/plugins/enterprise-workflow.js`) enforce recorded memories automatically across all 5 timings:
1. **Session & Subagent Start:** `<=200`-line `MEMORY.md` index injected automatically (with `[STALE?]` script existence checks).
2. **Every User Turn:** `<=5` relevant topic cards matched by keyword/module.
3. **File Read/Write (0-Token Distance):** Path-scoped rules injected directly onto `read`/`edit` tool outputs, and `block-write` paths physically reject manual edits.
4. **Compaction Survival:** Active rules survive `/compact`.
5. **Pre-Stop & Pre-PR Diff Audit:** `require-companion` and `block-write` rules are deterministically checked against `git diff`.

---

## When to Persist a Rule Immediately

Whenever the developer states or corrects a durable project convention — even in passing — record it immediately with `memory-engine.mjs --mode=remember` without creating any file inside the Git repository.

Record only durable project conventions (skip one-off ticket/sprint facts or rotating branches); if an `advise` rule is violated repeatedly in code, promote it via `sf-correct` to architecture, types/lint, or behavioral tests rather than piling on more prose.

### Choosing `--enforcement`

1. **`block-write`** — File is generated/synced by a script or owned externally (e.g., Confluence-managed `strings.xml`, generated protobuf/GraphQL schemas):
   ```bash
   node .audit/.runtime/scripts/memory-engine.mjs --mode=remember \
     --repo . \
     --scope project \
     --id "strings-confluence-sync" \
     --title "Never hand-edit strings.xml; sync from Confluence via script" \
     --enforcement block-write \
     --paths "**/res/values*/strings.xml" \
     --command "./scripts/sync_confluence_strings.sh" \
     --keywords "strings.xml,string,copy,i18n,localization,confluence" \
     --body "Business copy lives on Confluence. Never manually edit strings.xml; run ./scripts/sync_confluence_strings.sh to pull updated keys."
   ```

2. **`require-companion`** — Modifying certain paths requires updating companion tests/docs before completion or PR creation:
   ```bash
   node .audit/.runtime/scripts/memory-engine.mjs --mode=remember \
     --repo . \
     --scope project \
     --id "compose-screen-ui-test" \
     --title "Compose Screen changes require companion UI/unit test updates" \
     --enforcement require-companion \
     --paths "**/*Screen.kt" \
     --companion "**/*Test.kt" \
     --command "./gradlew testDebugUnitTest" \
     --keywords "screen,compose,uitest,test" \
     --body "Any modification to a Compose *Screen.kt file must include or update a matching *Test.kt verification."
   ```

3. **`advise`** (default) — Coding norms, UI design-system tokens, architecture or directory conventions injected at 0-token distance whenever matching files are read or edited:
   ```bash
   node .audit/.runtime/scripts/memory-engine.mjs --mode=remember \
     --repo . \
     --scope project \
     --id "compose-theme-tokens" \
     --title "Use MaterialTheme/AppTheme tokens instead of hardcoded Color(0x...)" \
     --enforcement advise \
     --paths "**/ui/**/*.kt,**/*Screen.kt" \
     --keywords "color,theme,ui,compose,tokens" \
     --body "Do not hardcode hex Color(0x...) or raw dp spacing in Screen composables; use the project's theme tokens."
   ```

### Team-Wide Sharing (`--scope team`) & Management
- Pass `--scope team` to share rules across teammates via `$AGENT_TEAM_MEMORY_DIR`.
- List active merged rules: `node .audit/.runtime/scripts/memory-engine.mjs --mode=list --repo .`
- Forget an obsolete rule: `node .audit/.runtime/scripts/memory-engine.mjs --mode=forget --repo . --id "<rule-id>"`
