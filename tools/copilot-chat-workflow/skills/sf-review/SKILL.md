---
name: sf-review
description: "Review changes since a fixed point (branch, commit, tag, or merge-base) along two independent parallel axes — Standards (repo idioms, recent git commits, project memory, constructor/test purity, and Fowler code smells) and Spec (Jira/issue/feature_list fidelity and legacy sanctity). Use when reviewing a branch, PR, WIP diff, or Stage 5 of spec-superflow."
---

# Two-Axis Blind Code Review (`sf-review`)

Two-axis review of the diff between `HEAD` (including working tree if dirty) and a fixed base point (`origin/<state.baseBranch>` / `<state.baseBranch>` from `feature-list.mjs --mode=show`, falling back to `main` when no workflow run is active):

- **Standards** — does the code conform to this repository's local conventions, recorded `sf-memory` rules, constructor/test purity, and baseline OOP design quality?
- **Spec** — does the code faithfully implement the originating Jira ticket / spec / `feature_list.json` steps without unrequested legacy deletions or scope creep?

Both axes run as **parallel read-only sub-agents** (`explore` / `readonly: true`) in fresh isolated contexts so neither sees the author's rationalization or pollutes the other's verdict.

## Process

### 1. Pin the fixed point & run static diff pre-check

Resolve `<fixed-point>` from the user's request, or `state.baseBranch` (`origin/<baseBranch>` if present, else `<baseBranch>`) from `node ~/.agent-workflow/scripts/feature-list.mjs --mode=show --repo .` (defaulting to `main` only when unset). Confirm `<fixed-point>` resolves (`git rev-parse <fixed-point>`) and capture:
- `git diff <fixed-point>...HEAD` (plus `git diff` if uncommitted edits exist) and `git log <fixed-point>..HEAD --oneline`
- `node ~/.agent-workflow/scripts/final-diff-audit.mjs --repo . --base <fixed-point>`

### 2. Identify the Spec source

Look for the originating spec in this order:
1. Active external workflow run: `node ~/.agent-workflow/scripts/feature-list.mjs --mode=show --repo .` (loads raw `jiraContext` including all chronological comments + `feature_list.json` items `#1..#N` and their `steps`).
2. A ticket/spec path or text passed by the user, or issue references in commit messages.
3. Any spec document referenced by the user. If none exists in a standalone ad-hoc review, ask the user or skip the Spec axis and note "no spec available".

### 3. Identify the Standards sources

1. Recorded external project memory: `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo .` plus any documented standards file in the repository (`CONTRIBUTING.md`, `CODING_STANDARDS.md` if present).
2. **Recent `HEAD`-relative repository commits (zero-doc local convention truth):** For every directory touched by `git diff` (UI, state/domain, data/mock/config, dependency manifests, and test suites), inspect `git log --no-merges -n 10 --format="%h %cs %s" --stat -- <touched-dir>` and read 1–2 real existing files on `<fixed-point>` in each touched layer. Local team conventions observed in recent `<fixed-point>` commits always override generic outside preferences (e.g. if recent repo screens extract strings to i18n resources, hardcoded user-facing literals fail; if the repo uses inline literals directly, inline literals pass; if the repo already has a mock/environment/data-loader mechanism, inventing a parallel ad-hoc mock fails).
3. **Fowler Code Smells & Test Authenticity Baseline** (applies everywhere unless an explicit repository standard overrides a stylistic heuristic):
   - **Zero Constructor & Test-Seam Pollution (Hard Gate):** Any failure from `final-diff-audit.mjs`, or exposing an internal helper, mapper, clock, dispatcher, lambda, or flag on an existing production constructor solely for unit-test mocking (even if callers pass a default/hardcoded instance) → hard `FAIL`.
   - **Boundary & External Schema Discipline (Hard Gate):** Leaking raw transport/framework wire DTOs across a module's public domain surface, or silently fabricating unrequested fields onto an existing production endpoint's authoritative wire DTO / mock fixture to piggyback unrelated feature data instead of isolating behind a dedicated port/operation seam → hard `FAIL`.
   - **Tautological / No-Op Fake Tests & Uninstalled Test Stack (Hard Gate):** Unit tests that never instantiate or exercise the real class/ViewModel/function under test (e.g. only testing `String.trim()` / `data class copy()`, mocking the subject itself, or copying the production formula into the expected value), or importing test libraries/runners absent from the repository's existing tests and dependency manifests → hard `FAIL`.
   - **Mysterious Name** — a function, variable, or type whose name hides what it does or holds → rename it.
   - **Duplicated Code** — the same logic shape repeated across hunks/files → extract the shared shape.
   - **Feature Envy** — a method reaching repeatedly into another object's getters more than its own state → move behavior onto the domain type.
   - **Data Clumps / Boolean Soup** — `>= 3` synchronized boolean status flags (`isLoading`, `isError`, `isSuccess`...) permitting illegal combined states, or fields travelling together → model as an explicit discriminated union / sealed state machine or value object (hard `FAIL` when illegal states can occur).
   - **Primitive Obsession** — raw primitives/strings standing in for a domain concept or adding a dependency without actually using its typed model → use the domain type or remove the dead dependency.
   - **Repeated Switches** — the same `switch`/`if`-cascade recurring across sites → replace with polymorphism or one shared dispatch table.
   - **Shotgun Surgery** — one logical change forcing scattered edits across unrelated files → co-locate what changes together.
   - **Divergent Change (God Class)** — stuffing an unrelated new domain responsibility directly into an already overloaded class → extract a cohesive collaborator (do not fail cohesive additions that naturally belong to the class).
   - **Speculative Generality & Middle Man** — single-implementation interfaces, unused dependencies, or pass-through wrappers that hide zero complexity (unless recent commits in this repo mandate that exact DI layer) → delete/inline.
   - **Message Chains & Refused Bequest** — deep `a.b().c().d()` chains or subclasses ignoring inherited contracts → encapsulate or prefer composition.

### 4. Spawn both read-only sub-agents in parallel

Send a single turn spawning **two parallel read-only sub-agents**:

#### Spec Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD` (and working tree diff), `final-diff-audit.mjs` output (`legacyDeletionWarnings`), and `feature-list.mjs --mode=show --repo .` (or user spec).
- Audit:
  1. **Every requirement / `feature_list.json` item (`#1..#N`) and its `steps`** line-by-line against real execution paths, async/lifecycle ordering, and boundary/empty/error handling (never trust self-reported `"passes": true`!). Whenever a touched module has a runnable local unit-test path in the repository, verify that **all key requirement branches, boundary conditions, and error/guard paths**—not just a single happy-path case—are exercised by behavioral tests against the real code.
  2. **Raw Jira & chronological comments** to ensure no late comment override or requirement was omitted.
  3. **Legacy Sanctity & Scope Creep:** Every `-` deleted line in legacy files must earn its place—unrequested deletion of legacy null checks, `try/catch`, fallback guards, or legacy comments, reformatting untouched code, breaking callers unnecessarily, or unrequested scope creep is an automatic `FAIL`.
- If an active `feature_list.json` run exists (`feature-list.mjs --mode=show` returned `ok: true`), execute the binding signoff command before returning (which automatically revokes `"passes": false` on any `--failed-indices`):
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=review --repo . --reviewer spec --verdict PASS|FAIL [--failed-indices 1,3] --summary "<1-line reason>"
  ```
- Output (`<= 300` words) starting with `## Spec Verdict: PASS` or `## Spec Verdict: FAIL`, item verdicts, and exact `file:line` fix/rollback instructions.

#### Standards Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD`, `final-diff-audit.mjs`, `memory-engine.mjs --mode=recall-session`, and **read 1–2 real existing files from recent `<fixed-point>` commits (`git log --no-merges -n 10 --format="%h %cs %s" --stat -- <dir>`) in every touched layer** (production, config/dependencies, and test directories).
- Audit against **Step 3** above: (a) Zero constructor & test-seam pollution; (b) Local team idiom & existing infrastructure/mock reuse alignment (respecting repo conventions over outside preferences); and (c) Fowler code smells & behavioral unit-test authenticity.
- If an active `feature_list.json` run exists, execute the binding signoff command before returning:
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=review --repo . --reviewer standards --verdict PASS|FAIL --summary "<1-line reason>"
  ```
- Output (`<= 350` words) starting with `## Standards Verdict: PASS` or `## Standards Verdict: FAIL`, separating **Hard Violations** (must fix before PR, citing `file:line` + repo precedent) from non-blocking **Judgment Notes**.

### 5. Aggregate side by side

Present `## Spec` and `## Standards` findings separately without merging or reranking across axes:
- Code that follows every local standard but implements the wrong behavior → **Standards PASS, Spec FAIL.**
- Code that satisfies the ticket but pollutes constructors, reinvents existing repo infrastructure, or fakes unit tests → **Spec PASS, Standards FAIL.**
