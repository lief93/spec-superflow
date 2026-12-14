---
name: spec-superflow
description: "Universal language-agnostic Jira-to-PR production workflow for enterprise repositories (Claude Code, Cursor, Codex, Antigravity, OpenCode, and GitHub Copilot Chat). Zero repo docs, full-subsystem git-recency reference discovery, cohesive OOP design, SHA-256 production-file freeze during test authoring, blast-radius proof, and dual-axis blind review."
---

# Spec Superflow (Universal Enterprise Jira -> Zero-Defect PR Workflow)

Works identically across **Claude Code, Cursor, Codex, Antigravity, OpenCode, and VS Code Copilot Chat** for **any programming language**.

Deterministic language-agnostic scripts live at `~/.agent-workflow/scripts/` (mirrored at `~/.copilot/scripts/`). All temporary run state lives outside the repository under `~/.agent-workflow/runs/` (`~/.copilot/runs/`).

## Non-Negotiable Principles

1. **Guard the Context Window (MANDATORY SUBAGENT DELEGATION):** This main thread is strictly the **Coordinator**. Do **NOT** directly edit `src/` files or run heavy `./gradlew` / test builds in the main Coordinator thread:
   - In **OpenCode**: invoke the `task` tool (`subagent_type: "explore"` for read-only Stage 1 scouting, Stage 2 architecture, and Stage 5 blind reviews; `subagent_type: "general"` for Stage 2 RED reproduction, Stage 3a `impl-worker`, Stage 3b `test-worker`, and Stage 4 `live-verifier`).
   - In **VS Code Copilot Chat / Claude Code / Antigravity**: invoke `runSubagent` / `Task` / `invoke_subagent`.
   - Always pass the repository root path, target issue details, and the matching role brief path under `roles/<role>.md` so each subagent returns only a `<55`-line summary to this Coordinator.
2. **Zero Repository Pollution:** Never create `.md`, `.scratch/`, `CONTEXT.md`, `ADR`, `.out-of-scope/`, or `.log` files inside the target Git repository, and never alter `.gitignore` for AI artifacts.
3. **Never Guess Ambiguous Requirements or Missing Figma Screen Nodes:** If Stage 1 surfaces missing acceptance criteria, conflicting comment overrides, unresolved multi-ticket delivery mode, or a **whole-repo / multi-screen Figma link without a confirmed single-screen `node-id`**, **stop immediately with `0` edits and ask the user** before Stage 2. Never guess UI layout purely from Jira prose when a Figma file is referenced!
4. **Legacy Code Sanctity & Infrastructure Reuse (Chesterton's Fence):** Never delete existing legacy null checks, `try/catch` blocks, fallback branches, or legacy comments unless the Jira ticket explicitly requires removing them. Reuse the repository's existing environment/mock/config/resource pipelines—never invent a parallel mock or config framework when one already exists in the codebase.
5. **Say-Once Project Memory (`project-memory`):** Whenever the user states or corrects a durable project convention (resource sync scripts, read-only files, Unit/UI/Screenshot test mandates, `CHANGELOG.md`, UI tokens), immediately persist it via `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=remember --repo <repoRoot> ...` so hooks and `final-diff-audit.mjs` enforce it automatically across all future sessions and subagents.

---

## 5-Stage Universal Pipeline

Track these 5 stages in your todo/steps tool and execute in strict sequence.

### Stage 1: Read-Only Full-Subsystem Scouting & Native Git-Recency Discovery
Spawn a **read-only subagent** instructed to follow [`roles/scout.md`](roles/scout.md):
1. Run `node ~/.agent-workflow/scripts/jira-fetch.mjs --repo <repoRoot> --issue "<ticket-or-multiple-urls>"` (supports **multiple Jira links/keys** in `--delivery-mode combined` 1-PR mode, `--delivery-mode separate` multi-PR queue mode, or `auto`; also inspects Figma URLs for whole-file / multi-screen container blockers) and `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo <repoRoot>`.
2. **Trace every subsystem the change touches end-to-end** (UI/State/ViewModel/Redux/Routing → Data/Environment/Mock/Config/Resources → Existing Test Suites & Dependency Manifests), using native `git log --no-merges -n 10 --format="%h %cs %s" --stat -- <dir>` and `git show --stat <commit>` (naturally anchored to checked-out `HEAD`, even on historical commits) to extract **`[Recent Reference Slice]`** across all layers + **`[Recent Test References]`** + **`[Legacy Patterns Not To Copy]`**.
3. If there are NO blocking ambiguities (and no `figmaScreenResolutionRequired: true` / `deliveryModeDecisionRequired: true`), initialize the external requirement checklist (`~/.agent-workflow/runs/<workspace>/<issue-key>/feature_list.json`, `category`/`description`/`steps`/`"passes": false`) via `node ~/.agent-workflow/scripts/feature-list.mjs --mode=init --repo <repoRoot> --items-json '<json>'`.
4. Return the `<55`-line full-subsystem mental model, vertical reference slice, existing test samples, and any blockers.
- **Gate 1:** Pause with `0` edits to ask the user whenever any blocker exists—including confirming the exact single-screen Figma Frame `node-id` (presenting any discovered `candidateFrames` when given a whole-repo Figma link), confirming `combined` vs `separate` PR delivery, or resolving ambiguous business rules.

### Stage 2: Scientific Red-Loop (for Bugs) & OOP Architecture Card
1. **If Bug Fix:** Spawn a verifier subagent with `bug-scientific-loop` to construct and run **one fast, deterministic command/test that fails in RED** on the exact symptom. Paste the failing output. No RED command = no code edits.
2. Spawn a **read-only subagent** instructed to follow [`roles/architect.md`](roles/architect.md) (applying `legacy-oop-discipline`):
   - Sketch **Shape A** vs **Shape B** (`Design It Twice`) and pick the deeper module;
   - Wire directly into the repository's **existing** data, environment/mock (e.g. `rawfile` / flavor / interceptor), and routing infrastructure discovered by `Scout`—never design a duplicate ad-hoc mock/config mechanism;
   - Replace `>=2` synced booleans with an explicit State Machine / Discriminated Union, and multi-branch dispatch ladders with Polymorphism / Strategy objects where appropriate;
   - Lock the **`Pre-agreed Test Seam`** aligned with `[Recent Test References]` (`0` test-induced constructor params; specify which layers have test suites in this repo).

### Stage 3: Physically Separated Implementation & Production-Frozen Unit Testing
1. **Stage 3a — Production Implementation Only (`roles/impl-worker.md`):**
   - If currently on `main` / `master` / `develop`, cut a clean branch first (`git checkout -b feat/<issue-key-lowercase>` or `fix/<issue-key-lowercase>`) so local `main` remains untouched.
   - Spawn a fresh coding subagent. Write **only production code** (`0` unit test edits; if Figma URLs exist, run `figma-to-ui` dual gates against the confirmed single-screen `node-id`).
   - Compile/typecheck green, then lock all non-test production files (SHA-256) before test authoring:
     ```bash
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=post-impl --repo <repoRoot>
     ```
2. **Stage 3b — Production-Frozen Unit Test Authoring (`roles/test-worker.md`):**
   - Spawn a **separate fresh subagent** to write behavioral tests at the `Pre-agreed Seam`, strictly reusing the installed test runner, imports, and base harness observed in `[Recent Test References]` and the module's dependency manifest.
   - All non-test production files are **BYTE-FOR-BYTE FROZEN (`prod-files-lock.json`)** during Stage 3b across all programming languages, physically preventing test-induced production constructor or backdoor mutations.
   - Compile and run tests green, then verify & unlock:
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
   - `Standards-Reviewer` compares `git diff` against recent `HEAD`-relative commits (`git log --stat`) across every touched layer (UI, state, data/mock/config, and tests), OOP smells, and unit-test authenticity, and stamps `--mode=review --reviewer standards`.
   - Fix and re-verify any `FAIL` verdict from either axis (any code edit automatically invalidates stale review signoffs until re-reviewed).
3. Run `node ~/.agent-workflow/scripts/feature-list.mjs --mode=verify --require-review --repo <repoRoot>` to confirm `0` unpassed checklist items and valid dual `PASS` signoffs on the current diff fingerprint.
4. Once verified:
   - Organize into 1–4 atomic commits matching the repo's commit style (if still on `main`/`master`, `open-pr.mjs` will automatically cut `feat/<issue-key>` or `fix/<issue-key>`).
   - Write a `<40`-line unslopped PR briefing (`## Why`, `## What changed`, `## Blast Radius`, `## Verification`; or fill `.github/pull_request_template.md` if the repository defines one) to `~/.agent-workflow/runs/<workspace>/<issue-key>/pr-body.md`, and publish the Pull Request via `open-pr.mjs` (which automatically attaches the clickable `## Jira` link, uploads any staged UI screenshots from `<issueDir>/screenshots/` or `--screenshot <png>` to `pr-assets/<branch>` with zero PR-diff clutter, and appends the `[x]` `## Checklist` from `feature_list.json`):
     ```bash
     node ~/.agent-workflow/scripts/open-pr.mjs --repo <repoRoot> --title "<PR Title>" --body-file "<externalPrBodyFile>"
     ```
   - Report the created/updated GitHub PR URL and verification summary. If running a `separate` multi-Jira queue (`remainingQueuedIssues.length > 0`), advance to the next ticket off clean trunk via `node ~/.agent-workflow/scripts/jira-fetch.mjs --advance-queue --repo <repoRoot>` (or pass `--advance-queue` to `open-pr.mjs`) and repeat Stages 1–5 for the next ticket.
