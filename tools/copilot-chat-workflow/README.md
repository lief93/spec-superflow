# Universal Enterprise Production Workflow (`Jira -> Zero-Defect PR`)

A zero-repo-pollution, deterministic production engineering workflow running across **VS Code Desktop GitHub Copilot Chat (`v1.123+`)**, **OpenCode (`v1.14+`)**, **Claude Code**, **Cursor**, **Codex**, and **Antigravity**.

Combines the empirical verification & context-isolation architecture of **`pstack`** with the deep-module OOP design, pre-agreed testing seams, and dual-axis blind review of **Matt Pocock's skills**, specifically hardened for legacy enterprise repositories.

## Key Guarantees

1. **Zero Business Repo Pollution:** All agents, skills, hooks, offline Tree-sitter WASM grammars, and run snapshots live exclusively under `~/.copilot/`. Zero `.md` files or `.gitignore` edits in your company Git repository.
2. **Git-Recency Golden Reference Discovery (`pick-golden-refs.mjs`):** Automatically ranks same-module `(Production File + Companion Test)` pairs merged in the last 6 months and denylists `>18`-month legacy files so agents copy current team standards without manual docs.
3. **Zero Constructor Pollution (`signature-and-quality-gate.mjs` + `final-diff-audit.mjs`):**
   - Physically separates production coding (`impl-worker`) from test authoring (`test-worker`);
   - Freezes all production class constructors (`public` and `internal`/`init`) via offline `web-tree-sitter` WASM (`Kotlin`, `Java`, `Swift`, `TypeScript/TSX/ArkTS`) + VS Code native `PreToolUse`/`Stop` hooks;
   - Catches single-variant inline concrete pass-throughs (`new Helper()` added to all production callers just for test mocking) and 1-implementation fake interfaces (`IFoo`/`FooImpl`).
4. **Legacy Code Sanctity & Anti-God-Class OOP Ratchet:**
   - Bans unrequested deletion of legacy null checks, `try/catch`, or comments (`Chesterton's Fence`);
   - Enforces `<= 40` lines/business function (`<= 65` declarative UI), `<= 3` control-flow nesting, `<= 8` cyclomatic complexity, `<= 4` parameters, and forces the **Sprout Class** pattern whenever a `> 400`-line legacy file would otherwise grow by `> 30` lines.
5. **Empirical Blast-Radius & Dual-Axis Blind Review:**
   - Runs live surface proofs (including zero-vision `figma-to-ui` dual pixel/SSIM gates for Figma tasks and red-to-green loop proofs for bugs), downstream blast-radius checks, `+`-line-only AI comment stripping, and parallel `spec-reviewer` + `standards-reviewer` (Fowler 12 OOP smells) blind reviews.
6. **Claude-Style 5-Timing Layered Project Memory (`memory-engine.mjs` + `project-memory`):**
   - Say a project convention once in plain language (e.g., Confluence string sync scripts, read-only files, UI/unit test mandates, `CHANGELOG.md` updates, UI tokens) and both **VS Code Copilot Hooks** (`~/.copilot/hooks/workflow-guards.json`) and **OpenCode Global Plugin** (`~/.config/opencode/plugins/enterprise-workflow.js`) share and enforce it across all 5 timings (`<=200`-line `MEMORY.md` session/subagent start index, per-turn `<=5` topic recall, 0-token-distance `read`/`edit` `<system-reminder>` injection + `block-write` physical denial, `/compact` survival, and pre-Stop / pre-PR `require-companion` diff audit) with **zero files added to the business repository**.
   - Supports optional team-shared rules directory via `AGENT_TEAM_MEMORY_DIR` alongside per-developer project memory under `~/.agent-workflow/memory/`.

## Installation (100% Offline Intranet Ready)

```bash
node tools/copilot-chat-workflow/install.mjs
```

Enable native skills & hooks in your VS Code User `settings.json` (`Cmd+Shift+P` -> `Preferences: Open User Settings (JSON)`):

```json
{
  "chat.useAgentSkills": true,
  "chat.useHooks": true
}
```

*(Optional)* For automatic intranet Jira REST fetching (instead of pasting ticket text directly into chat), export in your shell profile:

```bash
export JIRA_BASE_URL="https://jira.your-intranet.internal"
export JIRA_TOKEN="your-personal-access-token"
```

## Usage in VS Code Copilot Chat

1. Open your business repository in VS Code Desktop and open **Copilot Chat** (`Agent` mode).
2. Select **`jira-pilot`** from the Agent picker (`@jira-pilot`).
3. Paste a Jira URL, issue key, or ticket text (plus any Figma URL if applicable):
   ```text
   PROJ-4821 Support daily cross-border transfer quota validation (Figma: https://www.figma.com/design/...)
   ```
4. `jira-pilot` runs all 5 stages via isolated subagents and deterministic AST gates, stopping immediately if requirements have ambiguity, and once dual-axis blind reviews pass, automatically pushes the feature branch and opens the GitHub / GitHub Enterprise Pull Request via `open-pr.mjs` (`gh` CLI or `GITHUB_TOKEN` REST API).

## Running the Fault-Injection Verification Suite

```bash
node --test tools/copilot-chat-workflow/tests/workflow-gates.test.mjs
```
