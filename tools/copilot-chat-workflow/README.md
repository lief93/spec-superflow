# Spec Superflow — Universal Enterprise Production Workflow (`Jira -> Zero-Defect PR`)

A zero-repo-pollution, 100% language-agnostic production engineering workflow running across **VS Code Desktop GitHub Copilot Chat (`v1.123+`)** and **OpenCode (`v1.14+`)** (plus Claude Code, Cursor, Codex, and Antigravity).

## Core Architecture & Guarantees

1. **Workspace-first workflow:** Session hooks mirror lightweight scripts and skills under `<repoRoot>/.audit/.runtime/`, excluded via `.git/info/exclude`. Durable memory and dependency caches remain outside the business repository. Workflow reads should stay local; unrelated external files and restricted commands can still require approval.
2. **100% Language-Agnostic Runtime (Zero Native / WASM Dependencies):** Pure standard Node.js (`v18+`) scripts work identically across Kotlin, Swift, ArkTS, TypeScript, Java, Python, Go, Rust, C++, and more.
3. **Composable `sf-*` Atomic Skills (Zero Rigid Role or File-Lock State Machines):**
   - Production-proven atomic skills (`sf-how`, `sf-why`, `sf-clarify`, `sf-design`, `sf-debug`, `sf-sequence`, `sf-trail`, `sf-figma`, `sf-test`, `sf-blast-radius`, `sf-review`, `sf-no-comments`, `sf-babysit`, `sf-pickup`, `sf-conflict`, `sf-create-verify`, `sf-unslop`, `sf-interrogate`, `sf-correct`, `sf-reflect`, `sf-hillclimb`, `sf-ketchup`, `sf-memory`) can be invoked standalone at any time or orchestrated end-to-end by `Spec Superflow`.
   - Deterministically fetches factual Figma node & child-frame outlines (`jira-fetch.mjs` / `figma_fetch.mjs`) so the Agent confirms any uncertain or multi-screen Figma target upfront via `sf-clarify` with `0` code edits instead of blind UI guessing.
4. **pstack-Style Subagent Delegation & Verifiable Commit Sequencing (`sf-sequence` + `sf-trail`):**
   - Root `Spec Superflow` coordinator stays lean (`file/branch pointers, not inlined dumps`) and reviews `git diff` across fresh subagents;
   - Code-coupled features go to one owner. Verify the staged unit on the matching target before each commit. A module pass cannot clear a failed app build; rerun that build. Verify all consumers of shared changes and replay the original bug before committing a fix. Keep RED local and commit the passing regression with the fix.
   - These are agent instructions, not a compiler in the pre-commit hook. The hook checks diff hygiene. Independent Spec and Standards review stays after local commits and before push.
5. **Immutable `feature_list.json` + Dual-Axis Blind Review (`feature-list.mjs` + `open-pr.mjs`):**
   - SHA-256 question lock prevents deleting or altering acceptance criteria;
   - Parallel read-only `sf-review` (`Spec` + `Standards` with 12 Fowler code smells) verifies Jira/comment completeness, legacy guard deletions, local idioms, and test authenticity, stamping diff-hash-bound signoffs required before `open-pr.mjs` publishes a PR.
6. **5-Timing Layered Project Memory (`memory-engine.mjs`):**
   - Say a project rule once (e.g. protected resource sync scripts, required `CHANGELOG.md` companion updates), and both VS Code Hooks and the OpenCode Global Plugin enforce it across SessionStart, PromptSubmit, Pre/PostToolUse, Compaction, and Pre-PR Diff Audit.

## 1. Intranet Installation (Zero External Network Required)

```bash
node tools/copilot-chat-workflow/install.mjs
```

For VS Code only, run `node tools/copilot-chat-workflow/install.mjs --copilot-only` instead. This installs the shared runtime and Copilot files, binds hooks to the installing Node executable, registers the workspace-relative skill directory in user settings, and merges scoped terminal rules. No per-repo settings are needed. Reinstall if that Node executable moves. Existing opt-outs are reported in `vscodeSettings.blocked`; JSONC that cannot be parsed is left untouched. User settings do not override managed policies or workspace trust.

Optional on VS Code 1.150: build the [native Todo bridge](native-todo/README.md) from source inside your network. The workflow installer does not download or install it.

Copilot can select a user skill before a new repository's skills are indexed. The managed user skills are therefore discovery entries: they point to the full workspace instructions and local references. Seeing a user path on “Read skill” is expected; check the subsequent file reads for `.audit/.runtime/skills/`. Do not approve reads of external copies as a workaround.

Verify installation with the offline gate unit test suite:

```bash
node --test tools/copilot-chat-workflow/tests/workflow-gates.test.mjs
```

## 2. Automatic PR watch and optional intranet diagnostics

After creating or updating a PR, `open-pr.mjs` runs `watch-pr.mjs` in the same process every 60 seconds until ready or blocked. Draft requests, `--dry-run` and explicit `--no-watch` skip monitoring. Progress goes to stderr; stdout contains the final JSON. A nonzero result with `published: true` and `stage: PR_WATCH` means publication succeeded. Handle the watcher verdict, do not publish again. After a fix push, resume only the watcher. No automatic merges.

Commands inherit the environment of the running editor or terminal. Configure missing settings once through your approved environment or credential manager. Do not prefix commands with credentials or reload shell profiles before each run.

- Jira: `JIRA_BASE_URL` and `JIRA_TOKEN`. GitHub Enterprise: `GITHUB_TOKEN` or `GH_TOKEN`. Figma: `FIGMA_TOKEN`.
- For Jenkins failure logs, configure the trusted `JENKINS_URL` including any service path, plus `JENKINS_TOKEN` (Bearer or `user:apiToken`), or `JENKINS_USER` with `JENKINS_TOKEN`. Token alone no longer authorizes requests to a check URL.
- For failed SonarQube checks, configure `SONAR_HOST_URL` and `SONAR_TOKEN` (Bearer). The script uses the linked project key or `SONAR_PROJECT_KEY` and the current PR number for failed quality conditions and up to ten unresolved issues.
- Use trusted HTTPS endpoints. Diagnostics only follow matching service links, without redirects. Missing diagnostics never override GitHub's failed check. No checks registered after grace and retries is a blocker, not a pass.
- For an internal corporate root CA, `NODE_EXTRA_CA_CERTS` points to the PEM file.

*(Note: Even without `JIRA_TOKEN`, you can paste the Jira ticket summary, description, and comments directly into chat!)*

## 3. Testing in VS Code Copilot Chat or OpenCode

- **VS Code Desktop (GitHub Copilot Chat):**
  1. Reload VS Code window (`Developer: Reload Window`) after running `install.mjs`.
  2. Open your target business repository, open Copilot Chat (`Agent` mode), and select **`Spec Superflow`** from the Agent dropdown.
  3. Paste a Jira URL (if `JIRA_TOKEN` is set) or paste the Jira key + description + comments.
- **OpenCode CLI:**
  1. Open `opencode` inside your target business repository (`~/.config/opencode/plugins/enterprise-workflow.js` and `~/.config/opencode/skills/spec-superflow` are auto-loaded).
  2. Prompt: `Use spec-superflow to implement this ticket: <Jira URL or ticket text>`.
