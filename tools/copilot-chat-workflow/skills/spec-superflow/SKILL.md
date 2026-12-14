---
name: spec-superflow
description: "Universal language-agnostic Jira-to-PR production workflow for enterprise repositories (Claude Code, Cursor, Codex, Antigravity, OpenCode, and GitHub Copilot Chat). Zero repo docs, git-recency reference discovery, cohesive OOP design, SHA-256 production-file freeze during test authoring, blast-radius proof, and dual-axis blind review."
---

# Spec Superflow (Universal Enterprise Jira -> Zero-Defect PR Workflow)

Works identically across **Claude Code, Cursor, Codex, Antigravity, OpenCode, and VS Code Copilot Chat** for **any programming language**.

Deterministic language-agnostic scripts live at `~/.agent-workflow/scripts/` (mirrored at `~/.copilot/scripts/`). All temporary run state lives outside the repository under `~/.agent-workflow/runs/` (`~/.copilot/runs/`).

## Non-Negotiable Principles

1. **Guard the Context Window (MANDATORY SUBAGENT DELEGATION):** This main thread is strictly the **Coordinator**. Do **NOT** directly edit `src/` files or run heavy `./gradlew` / test builds in the main Coordinator thread:
   - In **OpenCode**: invoke the `task` tool (`subagent_type: "explore"` for read-only Stage 1 scouting, Stage 2 architecture, and Stage 5 blind reviews; `subagent_type: "general"` for Stage 2 RED reproduction, Stage 3a `impl-worker`, Stage 3b `test-worker`, and Stage 4 `live-verifier`).
   - In **VS Code Copilot Chat / Claude Code / Antigravity**: invoke `runSubagent` / `Task` / `invoke_subagent`.
   - Always pass the repository root path, target issue details, and the matching role brief path under `roles/<role>.md` so each subagent returns only a `<45`-line summary to this Coordinator.
2. **Zero Repository Pollution:** Never create `.md`, `.scratch/`, `CONTEXT.md`, `ADR`, `.out-of-scope/`, or `.log` files inside the target Git repository, and never alter `.gitignore` for AI artifacts.
3. **Never Guess Ambiguous Requirements:** If Stage 1 surfaces missing acceptance criteria, conflicting comment overrides, or ambiguous edge cases, **stop immediately and ask the user** before Stage 2.
4. **Legacy Code Sanctity (Chesterton's Fence):** Never delete existing legacy null checks, `try/catch` blocks, fallback branches, or legacy comments unless the Jira ticket explicitly requires removing them. Never reformat untouched lines. Shared APIs must stay backward-compatible (`0` edits to unrelated callers).
5. **Say-Once Project Memory (`project-memory`):** Whenever the user states or corrects a durable project convention (resource sync scripts, read-only files, Unit/UI/Screenshot test mandates, `CHANGELOG.md`, UI tokens), immediately persist it via `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=remember --repo <repoRoot> ...` so hooks and `final-diff-audit.mjs` enforce it automatically across all future sessions and subagents.

---

## 5-Stage Universal Pipeline

Track these 5 stages in your todo/steps tool and execute in strict sequence.

### Stage 1: Read-Only Scouting & Git-Recency Reference Discovery
Spawn a **read-only subagent** instructed to follow [`roles/scout.md`](roles/scout.md):
1. Run `node ~/.agent-workflow/scripts/jira-fetch.mjs --repo <repoRoot> --issue "<ticket-or-multiple-urls>"` (supports **multiple Jira links/keys**; pass `--delivery-mode combined` to merge all tickets into **1 unified PR**, `--delivery-mode separate` to queue **N independent branches & PRs**, or default `auto` which auto-merges linked parent/subtasks and flags `deliveryModeDecisionRequired: true` when multiple unlinked tickets need developer choice) and `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo <repoRoot>` to load any recorded project norms.
2. Run `node ~/.agent-workflow/scripts/pick-golden-refs.mjs --repo <repoRoot> --target "<target-module>"` to identify `<6m` **`[Golden Reference Pairs]`** (`productionFile` + `companionTestFile`) and `>18m` **`[Legacy Denylist]`** files.
3. Initialize the external Anthropic requirement checklist (`~/.agent-workflow/runs/<workspace>/<issue-key>/feature_list.json`, `category`/`description`/`steps`/`"passes": false`) via `node ~/.agent-workflow/scripts/feature-list.mjs --mode=init --repo <repoRoot> --items-json '<json>'`.
4. Return the `<45`-line subsystem mental model, golden reference conventions, legacy file line counts, and any requirement blind spots.
- **Gate 1:** Pause to ask the user if blind spots exist (including confirming `combined` 1-PR vs `separate` multi-PR delivery if `jira-fetch` returned `deliveryModeDecisionRequired: true`). For multi-PR cross-system tasks, show a `<15`-line Unit dependency checklist and wait for `go`.

### Stage 2: Scientific Red-Loop (for Bugs) & OOP Architecture Card
1. **If Bug Fix:** Spawn a verifier subagent with `bug-scientific-loop` to construct and run **one fast, deterministic command/test that fails in RED** on the exact symptom. Paste the failing output. No RED command = no code edits.
2. Spawn a **read-only subagent** instructed to follow [`roles/architect.md`](roles/architect.md) (applying `legacy-oop-discipline`):
   - Sketch **Shape A** vs **Shape B** (`Design It Twice`) and pick the deeper module;
   - Replace `>=2` synced booleans with an explicit State Machine / Discriminated Union, and multi-branch dispatch ladders with Polymorphism / Strategy objects where appropriate;
   - Extract a cohesive domain collaborator (**Sprout Class**) only when adding a genuinely independent domain responsibility to an already overloaded legacy class (never fragment cohesive handlers just for line-count cosmetics);
   - Lock the **`Pre-agreed Test Seam`** reusing existing public seams and `[Golden Reference Test]` (`0` test-induced constructor params; if a framework shell requires an internal pure helper seam, specify it now so Stage 3a implements it before production files freeze).

### Stage 3: Physically Separated Implementation & Production-Frozen Unit Testing
1. **Stage 3a — Production Implementation Only (`roles/impl-worker.md`):**
   - If currently on `main` / `master` / `develop`, cut a clean branch first (`git checkout -b feat/<issue-key-lowercase>` or `fix/<issue-key-lowercase>`) so local `main` remains untouched.
   - Spawn a fresh coding subagent. Write **only production code** (`0` unit test edits; if Figma URLs exist, run `figma-to-ui` dual gates).
   - Compile/typecheck green, then lock all non-test production files (SHA-256) before test authoring:
     ```bash
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=post-impl --repo <repoRoot>
     ```
2. **Stage 3b — Production-Frozen Unit Test Authoring (`roles/test-worker.md`):**
   - Spawn a **separate fresh subagent** to write behavioral tests at the `Pre-agreed Seam`.
   - All non-test production files are **BYTE-FOR-BYTE FROZEN (`prod-files-lock.json`)** during Stage 3b across all programming languages, physically preventing test-induced production constructor or backdoor mutations.
   - Run unit tests green, then verify & unlock:
     ```bash
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=guard-test --repo <repoRoot> && \
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=unlock --repo <repoRoot>
     ```

### Stage 4: Empirical Verification & Blast-Radius Proof
Spawn a verification subagent following [`roles/live-verifier.md`](roles/live-verifier.md) to:
1. Prove live behavior on the matching surface and flip each verified requirement in `feature_list.json` to `"passes": true` via `node ~/.agent-workflow/scripts/feature-list.mjs --mode=pass --repo <repoRoot> --index <1..N>` (never deleting or altering `description`/`steps`);
2. Prove **Blast Radius** safety (serialization, defaults, lifecycle, downstream callers) by executing real downstream tests/commands;
3. Probe boundary/null/duplicate/flag-off inputs. Loop back to Stage 3 on any reproducible failure.

### Stage 5: Static Diff Audit, Parallel Dual-Axis Blind Review & Handoff
1. Run `node ~/.agent-workflow/scripts/final-diff-audit.mjs --repo <repoRoot>`.
2. Spawn **two parallel read-only subagents** ([`roles/spec-reviewer.md`](roles/spec-reviewer.md) and [`roles/standards-reviewer.md`](roles/standards-reviewer.md)):
   - `Spec-Reviewer` audits every item in `feature_list.json` (`description` + `steps`) against `git diff` (revoking false self-reported `passes: true`), checks raw Jira comments and legacy deletions, and stamps `--mode=review --reviewer spec`;
   - `Standards-Reviewer` compares `git diff` against `[Golden Reference Pairs]`, OOP smells, and unit-test authenticity, and stamps `--mode=review --reviewer standards`.
   - Fix and re-verify any `FAIL` verdict from either axis (any code edit automatically invalidates stale review signoffs until re-reviewed).
3. Run `node ~/.agent-workflow/scripts/feature-list.mjs --mode=verify --require-review --repo <repoRoot>` to confirm `0` unpassed checklist items and valid dual `PASS` signoffs on the current diff fingerprint.
4. Once verified:
   - Organize into 1–4 atomic commits matching the repo's commit style (if still on `main`/`master`, `open-pr.mjs` will automatically cut `feat/<issue-key>` or `fix/<issue-key>`).
   - Write a `<40`-line unslopped PR briefing (`## Why`, `## What changed`, `## Blast Radius`, `## Verification`; or fill `.github/pull_request_template.md` if the repository defines one) to `~/.agent-workflow/runs/<workspace>/<issue-key>/pr-body.md`, and publish the Pull Request via `open-pr.mjs` (which automatically attaches the clickable `## Jira` link, uploads any staged UI screenshots from `<issueDir>/screenshots/` or `--screenshot <png>` to `pr-assets/<branch>` with zero PR-diff clutter, and appends the `[x]` `## Checklist` from `feature_list.json`):
     ```bash
     node ~/.agent-workflow/scripts/open-pr.mjs --repo <repoRoot> --title "<PR Title>" --body-file "<externalPrBodyFile>"
     ```
   - Report the created/updated GitHub PR URL and verification summary. If running a `separate` multi-Jira queue (`remainingQueuedIssues.length > 0`), advance to the next ticket off clean trunk via `node ~/.agent-workflow/scripts/jira-fetch.mjs --advance-queue --repo <repoRoot>` (or pass `--advance-queue` to `open-pr.mjs`) and repeat Stages 1–5 for the next ticket.
