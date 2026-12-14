# Spec Superflow — Universal Enterprise Production Workflow (`Jira -> Zero-Defect PR`)

A zero-repo-pollution, 100% language-agnostic production engineering workflow running across **VS Code Desktop GitHub Copilot Chat (`v1.123+`)** and **OpenCode (`v1.14+`)** (plus Claude Code, Cursor, Codex, and Antigravity).

## Core Architecture & Guarantees

1. **Zero Business Repo Pollution:** All agents, skills, hooks, scripts, project memories, and run artifacts live exclusively under `~/.agent-workflow/` and `~/.copilot/`. Zero `.md` files or `.gitignore` edits in your business Git repository.
2. **100% Language-Agnostic Runtime (Zero Native / WASM Dependencies):** Pure standard Node.js (`v18+`) scripts work identically across Kotlin, Swift, ArkTS, TypeScript, Java, Python, Go, Rust, C++, and more.
3. **Full-Subsystem End-to-End Scouting & Native `HEAD`-Relative Git-Recency Discovery (`Scout` + `jira-fetch.mjs`):**
   - Traces every subsystem touched by a requirement (`UI / State / ViewModel / Redux / Routing → Data / Mock / Environment Config → Existing Test Suites & Dependency Manifests`) and uses native `git log --no-merges --stat` relative to checked-out `HEAD` (immune to historical commit checkouts) to reuse existing repo infrastructure and real compilable test stacks without manual docs.
   - Detects whole-repo or multi-screen `CANVAS`/`SECTION` Figma links (`figmaScreenResolutionRequired: true`), discovers matching candidate screen Frames, and enforces a Stage 1 `0`-edit confirmation stop instead of blind UI guessing.
4. **Physical Write/Test Separation & SHA-256 Production-File Freeze (`signature-and-quality-gate.mjs`):**
   - Root `Spec Superflow` coordinator is strictly blocked from direct source edits or heavy builds;
   - Production implementation (`impl-worker`) and test verification (`test-worker`) run in separate fresh subagent sessions;
   - All non-test production files are SHA-256 locked (`prod-files-lock.json`) during Stage 3b test authoring (any 1-byte mutation is denied and restored).
5. **Immutable `feature_list.json` + Dual-Axis Blind Review (`feature-list.mjs` + `open-pr.mjs`):**
   - SHA-256 question lock prevents deleting or altering acceptance criteria;
   - Parallel read-only `Spec Superflow Reviewer (Spec)` and `Spec Superflow Reviewer (Standards)` verify Jira/comment completeness, legacy guard deletions, local idioms, and test authenticity, stamping diff-hash-bound signoffs required before `open-pr.mjs` publishes a PR.
6. **5-Timing Layered Project Memory (`memory-engine.mjs`):**
   - Say a project rule once (e.g. protected resource sync scripts, required `CHANGELOG.md` companion updates), and both VS Code Hooks and the OpenCode Global Plugin enforce it across SessionStart, PromptSubmit, Pre/PostToolUse, Compaction, and Pre-PR Diff Audit.

## 1. Intranet Installation (Zero External Network Required)

```bash
node tools/copilot-chat-workflow/install.mjs
```

Verify installation with the offline gate unit test suite (`11/11` suites):

```bash
node --test tools/copilot-chat-workflow/tests/workflow-gates.test.mjs
```

## 2. Optional Intranet Environment Variables (Jira & GitHub Enterprise)

If your intranet shell has Personal Access Tokens for Jira and GitHub Enterprise:

```bash
export JIRA_BASE_URL="https://jira.your-company.internal"
export JIRA_TOKEN="your-jira-pat-token"
export GITHUB_TOKEN="your-ghe-pat-token"
# If intranet HTTPS uses an internal corporate root CA:
# export NODE_EXTRA_CA_CERTS="/path/to/company-root-ca.pem"
```

*(Note: Even without `JIRA_TOKEN`, you can paste the Jira ticket summary, description, and comments directly into chat!)*

## 3. Testing in VS Code Copilot Chat or OpenCode

- **VS Code Desktop (GitHub Copilot Chat):**
  1. Reload VS Code window (`Developer: Reload Window`) after running `install.mjs`.
  2. Open your target business repository, open Copilot Chat (`Agent` mode), and select **`Spec Superflow`** from the Agent dropdown.
  3. Paste a Jira URL (if `JIRA_TOKEN` is set) or paste the Jira key + description + comments.
- **OpenCode CLI:**
  1. Open `opencode` inside your target business repository (`~/.config/opencode/plugins/enterprise-workflow.js` and `~/.config/opencode/skills/spec-superflow` are auto-loaded).
  2. Prompt: `使用 spec-superflow 完成以下需求：<Jira URL 或工单全文>`.
