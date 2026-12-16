# Spec Superflow — Universal Enterprise Production Workflow (`Jira -> Zero-Defect PR`)

A zero-repo-pollution, 100% language-agnostic production engineering workflow running across **VS Code Desktop GitHub Copilot Chat (`v1.123+`)** and **OpenCode (`v1.14+`)** (plus Claude Code, Cursor, Codex, and Antigravity).

## Core Architecture & Guarantees

1. **Zero Business Repo Pollution & Zero Out-of-Workspace Prompts:** Durable project memories live under `~/.agent-workflow/memory/`, while lightweight workflow scripts, atomic `sf-*` skills, and per-task `.audit/` artifacts are automatically mirrored as real workspace-local files under `<repoRoot>/.audit/.runtime/` and excluded via `.git/info/exclude` — zero out-of-workspace VS Code permission prompts, zero committed `.md` files, and zero `.gitignore` edits in your business Git repository.
2. **100% Language-Agnostic Runtime (Zero Native / WASM Dependencies):** Pure standard Node.js (`v18+`) scripts work identically across Kotlin, Swift, ArkTS, TypeScript, Java, Python, Go, Rust, C++, and more.
3. **Composable `sf-*` Atomic Skills (Zero Rigid Role or File-Lock State Machines):**
   - Production-proven atomic skills (`sf-how`, `sf-why`, `sf-clarify`, `sf-design`, `sf-debug`, `sf-sequence`, `sf-trail`, `sf-figma`, `sf-test`, `sf-blast-radius`, `sf-review`, `sf-no-comments`, `sf-babysit`, `sf-pickup`, `sf-conflict`, `sf-create-verify`, `sf-unslop`, `sf-interrogate`, `sf-correct`, `sf-reflect`, `sf-hillclimb`, `sf-ketchup`, `sf-memory`) can be invoked standalone at any time or orchestrated end-to-end by `Spec Superflow`.
   - Detects whole-repo or multi-screen `CANVAS`/`SECTION` Figma links (`figmaScreenResolutionRequired: true`), discovers matching candidate screen Frames, and enforces a Stage 1 `0`-edit confirmation stop via `sf-clarify` instead of blind UI guessing.
4. **pstack-Style Subagent Delegation & Verifiable Commit Sequencing (`sf-sequence` + `sf-trail`):**
   - Root `Spec Superflow` coordinator stays lean (`file/branch pointers, not inlined dumps`) and reviews `git diff` across fresh subagents;
   - Code-coupled features go to a single owner subagent sequencing small verifiable commits (`scaffold/types -> feature/UI -> behavioral tests`, or `failing test -> fix` for Bugs) with zero stateful file locks.
5. **Immutable `feature_list.json` + Dual-Axis Blind Review (`feature-list.mjs` + `open-pr.mjs`):**
   - SHA-256 question lock prevents deleting or altering acceptance criteria;
   - Parallel read-only `sf-review` (`Spec` + `Standards` with 12 Fowler code smells) verifies Jira/comment completeness, legacy guard deletions, local idioms, and test authenticity, stamping diff-hash-bound signoffs required before `open-pr.mjs` publishes a PR.
6. **5-Timing Layered Project Memory (`memory-engine.mjs`):**
   - Say a project rule once (e.g. protected resource sync scripts, required `CHANGELOG.md` companion updates), and both VS Code Hooks and the OpenCode Global Plugin enforce it across SessionStart, PromptSubmit, Pre/PostToolUse, Compaction, and Pre-PR Diff Audit.

## 1. Intranet Installation (Zero External Network Required)

```bash
node tools/copilot-chat-workflow/install.mjs
```

Verify installation with the offline gate unit test suite (`18/18` suites):

```bash
node --test tools/copilot-chat-workflow/tests/workflow-gates.test.mjs
```

## 2. Optional Intranet Environment Variables (Jira, GitHub Enterprise & Jenkins)

If your intranet shell has Personal Access Tokens for Jira, GitHub Enterprise, and (optionally) Jenkins:

```bash
export JIRA_BASE_URL="https://jira.your-company.internal"
export JIRA_TOKEN="your-jira-pat-token"
export GITHUB_TOKEN="your-ghe-pat-token"
# Optional: when set, watch-pr.mjs also fetches compacted Jenkins /consoleText excerpts on PR CI failure
# (supports "user:apiToken" Basic auth, JENKINS_USER + JENKINS_TOKEN, or Bearer token; works without it too):
# export JENKINS_TOKEN="your-user:your-jenkins-api-token"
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
  2. Prompt: `Use spec-superflow to implement this ticket: <Jira URL or ticket text>`.
