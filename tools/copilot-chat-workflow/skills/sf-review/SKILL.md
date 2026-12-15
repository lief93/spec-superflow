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

### 3. Identify the Standards sources (Two Strict Tiers: Hard Violations vs. Smell Judgment Notes)

#### Tier A — Hard Violations (Any Breach = `## Standards Verdict: FAIL`)
1. **Recorded Project Memory & Documented Repo Standards:** `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo .` plus any documented standards file in the repository (`CONTRIBUTING.md`, `CODING_STANDARDS.md` if present).
2. **Established Local Repository Conventions (`HEAD`-relative sibling truth):** For every directory/layer touched by `git diff` (UI, state/domain, data/mock/config, dependency manifests, and test suites), inspect `git log --no-merges -n 10 --format="%h %cs %s" --stat -- <touched-dir>` and read 1–2 real existing sibling files on `<fixed-point>`. Established conventions consistently followed by existing sibling files in this repository are **binding standards, never optional suggestions**—bypassing, wrapping around, or introducing a parallel mechanism alongside the repository's unified mechanisms (whether for resources, styling/design system, state, DI, data/mock loading, or tests) is a **Hard Violation (`FAIL`)**, regardless of whether runtime or visual checks pass. Conversely, where local repo precedent endorses a pattern, it always overrides generic outside preferences.
3. **Seam, Boundary & Test Authenticity Invariants:**
   - **Zero Constructor & Test-Seam Pollution:** Any failure from `final-diff-audit.mjs`, or exposing an internal helper, mapper, clock, dispatcher, lambda, or flag on an existing production constructor solely for unit-test mocking → `FAIL`.
   - **Boundary & Type System Discipline:** Leaking raw transport/framework types across a module's public domain surface, hand-rolling a parallel duplicated config/schema alongside an authoritative one, or fabricating unverified fields onto an external endpoint's wire DTO instead of isolating behind a dedicated port/operation seam → `FAIL`.
   - **Tautological / No-Op Fake Tests & Uninstalled Test Stack:** Unit tests that never instantiate or exercise the real class/ViewModel/function under test, copy production formulas into expected values, or import test libraries/runners absent from the repository's existing tests and dependency manifests → `FAIL`.
   - **Illegal Combined States (`Boolean Soup`):** `>= 3` synchronized boolean status flags (`isLoading`, `isError`, `isSuccess`...) permitting impossible combined states instead of an explicit discriminated union / sealed state machine → `FAIL`.

#### Tier B — Baseline Fowler Code Smells (Non-Blocking `Judgment Notes` — Repo Overrides)
On top of Tier A, carry the Fowler smell baseline (_Refactoring_, ch.3) below. **Two rules bind Tier B:** (1) **The repo overrides** — wherever an established Tier A repo convention endorses something Tier B would flag, suppress the smell; (2) **Always a judgment call** — Tier B smells are labelled heuristics (`Judgment Notes`), whereas Tier A breaches above are **always `Hard Violations` (`FAIL`) and must never be downgraded into `Judgment Notes`**:
- **Mysterious Name** — a function, variable, or type whose name hides what it does or holds → rename it.
- **Duplicated Code** — the same logic shape repeated across hunks/files → extract the shared shape.
- **Feature Envy** — a method reaching repeatedly into another object's getters more than its own state → move behavior onto the domain type.
- **Data Clumps** — the same few fields or parameters travelling together repeatedly → bundle into a domain type.
- **Primitive Obsession** — raw primitives/strings standing in for a domain concept or adding a dependency without using its typed model → use the domain type or remove the dead dependency.
- **Repeated Switches** — the same `switch`/`if`-cascade recurring across sites → replace with polymorphism or one shared dispatch table.
- **Shotgun Surgery** — one logical change forcing scattered edits across unrelated files → co-locate what changes together.
- **Divergent Change (God Class)** — stuffing an unrelated new domain responsibility directly into an already overloaded class → extract a cohesive collaborator (do not flag cohesive additions that naturally belong to the class).
- **Speculative Generality & Middle Man** — single-implementation interfaces, unused dependencies, or pass-through wrappers that hide zero complexity (unless Tier A repo conventions mandate that layer) → delete/inline.
- **Message Chains & Refused Bequest** — deep `a.b().c().d()` chains or subclasses ignoring inherited contracts → encapsulate or prefer composition.

### 4. Spawn both read-only sub-agents in parallel

Send a single turn spawning **two parallel read-only sub-agents**:

#### Spec Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD` (and working tree diff), `final-diff-audit.mjs` output (`legacyDeletionWarnings`), and `feature-list.mjs --mode=show --repo .` (or user spec).
- Audit:
  1. **(a) Missing or partial requirements:** Check every requirement / `feature_list.json` item (`#1..#N`), its `steps`, and raw Jira + chronological comments line-by-line against real execution paths, async/lifecycle ordering, and boundary/empty/error handling (never trust self-reported `"passes": true`!). Whenever a touched module has a runnable local unit-test path in the repository, verify that **all key requirement branches, boundary conditions, and error/guard paths**—not just a single happy-path case—are exercised by behavioral tests against the real code.
  2. **(b) Unrequested behavior & over-engineering (`Scope Creep` → automatic `FAIL`):** Flag any behavior, extra abstraction or override pipeline, signal threading, or parallel duplicated config/source file in the diff that the spec never asked for (`Laziness Protocol` / single source of truth violation).
  3. **(c) Wrong implementation & Chesterton's Fence (`FAIL`):** Flag requirements that look implemented on the surface but behave wrongly in runtime/edge cases, plus any unrequested deletion of **out-of-scope** legacy null checks, `try/catch`, fallback guards, or legacy comments, reformatting untouched code, or breaking callers unnecessarily (whereas cleanly removing **in-scope** dead branches/comments superseded by the ticket's new logic after checking `sf-why` is valid `Subtract Before You Add` and preferred over stacking dead parallel branches).
- If an active `feature_list.json` run exists (`feature-list.mjs --mode=show` returned `ok: true`), execute the binding signoff command before returning (which automatically revokes `"passes": false` on any `--failed-indices`):
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=review --repo . --reviewer spec --verdict PASS|FAIL [--failed-indices 1,3] --summary "<1-line reason>"
  ```
- Output (`<= 300` words) starting with `## Spec Verdict: PASS` or `## Spec Verdict: FAIL`, item verdicts, and exact `file:line` fix/rollback instructions.

#### Standards Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD`, `final-diff-audit.mjs`, `memory-engine.mjs --mode=recall-session`, and **read 1–2 real existing files from recent `<fixed-point>` commits (`git log --no-merges -n 10 --format="%h %cs %s" --stat -- <dir>`) in every touched layer** (production, config/dependencies, and test directories).
- Audit against **Step 3** above: any **Tier A** breach (recorded memory/standards, established sibling-file repository conventions & mechanisms, or seam/boundary/test authenticity) is a **Hard Violation** requiring `verdict: FAIL`; **Tier B** Fowler smells are reported only as non-blocking **Judgment Notes** (suppressed whenever Tier A repo precedent endorses the pattern).
- If an active `feature_list.json` run exists, execute the binding signoff command before returning:
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=review --repo . --reviewer standards --verdict PASS|FAIL --summary "<1-line reason>"
  ```
- Output (`<= 350` words) starting with `## Standards Verdict: PASS` or `## Standards Verdict: FAIL`, separating **Hard Violations** (Tier A — must fix before PR, citing `file:line` + repo precedent) from non-blocking **Judgment Notes** (Tier B baseline smells only).

### 5. Aggregate side by side

Present `## Spec` and `## Standards` findings separately without merging or reranking across axes:
- Code that follows every local standard but implements the wrong behavior → **Standards PASS, Spec FAIL.**
- Code that satisfies the ticket but pollutes constructors, reinvents existing repo infrastructure, or fakes unit tests → **Spec PASS, Standards FAIL.**
