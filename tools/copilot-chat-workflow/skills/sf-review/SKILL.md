---
name: sf-review
description: "Review changes since a fixed point (branch, commit, tag, or merge-base) along two independent parallel axes — Standards (repo idioms, recent git commits, project memory, constructor/test purity, and Fowler code smells) and Spec (Jira/issue/feature_list fidelity and legacy sanctity). Use when reviewing a branch, PR, WIP diff, or Stage 5 of spec-superflow."
---

# Two-Axis Blind Code Review (`sf-review`)

You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff.

Two-axis review of the diff between `HEAD` (including working tree if dirty) and a fixed base point (`origin/<state.baseBranch>` / `<state.baseBranch>` from `feature-list.mjs --mode=show`, falling back to `main` when no workflow run is active):

- **Standards** — does the code conform to this repository's local conventions, recorded `sf-memory` rules, constructor/test purity, and baseline OOP design quality?
- **Spec** — does the code faithfully implement the originating Jira ticket / spec / `feature_list.json` steps without unrequested legacy deletions or scope creep?

Both axes run as **parallel read-only sub-agents** in fresh isolated contexts so neither sees the author's rationalization or pollutes the other's verdict. An assigned reviewer performs only its own axis, never spawns another reviewer and never edits the candidate. The only permitted review write is its own prescribed workflow signoff for an active run.

## Process

### 1. Pin the fixed point & run static diff pre-check

Resolve `<fixed-point>` from the user's request, or `state.baseBranch` (`origin/<baseBranch>` if present, else `<baseBranch>`) from `node .audit/.runtime/scripts/feature-list.mjs --mode=show --repo .` (defaulting to `main` only when unset). Confirm `<fixed-point>` resolves (`git rev-parse <fixed-point>`) and the diff is non-empty (a bad ref or empty diff fails here—not inside two parallel sub-agents), then capture:
- `git diff <fixed-point>...HEAD` (plus `git diff` only if task edits are still uncommitted; when all task changes are committed and remaining unstaged edits are verified local-only developer configs excluded from the PR, inspect strictly `<fixed-point>...HEAD` and pass `--committed-only` to `final-diff-audit.mjs` and `feature-list.mjs --mode=review`) and `git log <fixed-point>..HEAD --oneline`
- `node .audit/.runtime/scripts/final-diff-audit.mjs --repo . --base <fixed-point> [--committed-only]`

### 2. Identify the Spec source (Originating Ticket / Prompt is the Sole Authority)

Look for the originating spec in this order:
1. Active external workflow run: `node .audit/.runtime/scripts/feature-list.mjs --mode=show --repo .` — **the raw `jiraContext` (summary, description, chronological comments, and fetched QA GitHub test cases in `qaTargets`) plus the user's prompt, linked external specs, and user-confirmed clarifications are the sole authoritative Spec.** `feature_list.json` (`#1..#N`) is strictly an execution progress tracker derived from that spec; self-authored `feature_list.json` steps (`"source": "ai-supplement"` / `"ai-e2e"`) **never** authorize or require extra technical behavior absent from the originating ticket, QA test cases, prompt, or user-confirmed clarifications.
2. A ticket/spec path or text passed by the user, or issue references in commit messages.
3. Any spec document referenced by the user. If none exists in a standalone ad-hoc review, ask the user or skip the Spec axis and note "no spec available".

### 3. Identify the Standards sources (Two Strict Tiers: Hard Violations vs. Smell Judgment Notes)

#### Tier A — Hard Violations (Any Breach = `## Standards Verdict: FAIL`)
1. **Recorded Project Memory & Documented Repo Standards:** `node .audit/.runtime/scripts/memory-engine.mjs --mode=recall-session --repo .` plus any documented standards file in the repository (`CONTRIBUTING.md`, `CODING_STANDARDS.md` if present).
2. **Established Local Repository Conventions (`HEAD`-relative sibling truth):** For every directory/layer touched by `git diff` (UI, state/domain, data/mock/config, dependency manifests, and each touched test directory/source set), read representative existing same-kind sibling files on `<fixed-point>` (and search across the repository when auditing whether newly hand-rolled helpers, UI components, or mechanisms reinvent existing repo infrastructure; use `git log` only as a fallback when same-kind siblings conflict on legacy vs. current style or when historical motivation is needed). Established conventions consistently followed by existing sibling files in that directory/source set are **binding standards, never optional suggestions**—bypassing, wrapping around, or introducing a parallel mechanism alongside the repository's unified mechanisms (whether for resources/string lookup, styling/design system, state/error containers, file/variant granularity, DI, data/mock loading, or a test suite's established layer seam, base classes, fixtures/helpers, mocks, and assertions) is a **Hard Violation (`FAIL`)**, regardless of whether runtime or visual checks pass. **The repo overrides:** wherever recorded project memory, documented repo standards, or established sibling precedent in that directory/source set endorses a seam or pattern, it overrides all generic design, test, or smell rules below.
3. **Objective Seam & Test Authenticity Invariants:**
   - **Zero Constructor & Test-Seam Pollution:** Any failure from `final-diff-audit.mjs`, or exposing an internal helper, mapper, clock, dispatcher, lambda, or flag on an existing production constructor solely for unit-test mocking → `FAIL`.
   - **Tautological / No-Op Fake Tests & Uninstalled Test Stack:** Tests that never exercise the real subject of that test suite's seam (e.g., mocking the subject itself rather than the boundary established by sibling tests in that directory), copy production formulas into expected values, or import test libraries/runners absent from the repository's existing tests and dependency manifests → `FAIL`.

#### Tier B — Baseline Fowler Code Smells (Non-Blocking `Judgment Notes` — Repo Overrides)
On top of Tier A, carry the Fowler smell baseline (_Refactoring_, ch.3) below. **Two rules bind Tier B:** (1) **The repo overrides** — wherever an established Tier A repo convention endorses something Tier B would flag, suppress the smell; (2) **Always a judgment call** — Tier B smells are labelled heuristics (`Judgment Notes`), whereas Tier A breaches above are **always `Hard Violations` (`FAIL`) and must never be downgraded into `Judgment Notes`**. Skip anything compiler/linter tooling already enforces automatically:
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

Coordinator only: launch **two parallel read-only sub-agents**. Pass **file pointers, not inlined context**—each reviewer's kickoff prompt MUST be a **closed 3-part pointer brief**:
1. `Read .audit/.runtime/skills/sf-review/SKILL.md in full before anything else.`
2. Assigned axis (`spec` or `standards`), pinned `<fixed-point>`, and the diff/commit commands (`git diff <fixed-point>...HEAD`, `git log <fixed-point>..HEAD --oneline`, plus `--committed-only` when applicable).
3. File/command pointers only (`node .audit/.runtime/scripts/feature-list.mjs --mode=show --repo .` or raw spec path for `spec`; standards file paths for `standards`) — **never** inline implementation summaries, explanations of failures, or waiver rationalizations.

In Copilot SDK use two distinct `task` calls with a subagent role that includes terminal/command execution capability (e.g. `general-purpose` rather than a command-less `explore` role) so each reviewer can run `git diff`, `final-diff-audit.mjs`, and its own `feature-list.mjs --mode=review` signoff command while remaining strictly non-editing on repository files—not a Local-only `readonly` argument. Collect both final reports by agent ID with `read_agent` if asynchronous. For active runs require both reviewers' own signoffs and `feature-list.mjs --mode=verify --require-review` on that same diff. If delegation or signing is denied, report the blocked axis; never grant extra permissions, sign for a reviewer or infer PASS from task completion.

#### Spec Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD` (and working tree diff), `final-diff-audit.mjs` output (`legacyDeletionWarnings`), and `feature-list.mjs --mode=show --repo .` (or user spec).
- Audit (**quote the originating Jira / user spec line for every finding**; hold or block only for a defect introduced by this diff or a missing requirement explicitly asked for by the spec, and **report any pre-existing limitation in shared base code in one non-blocking line**):
  1. **(a) Missing or partial requirements (`Quote the spec line`):** Requirements the originating Jira / user spec (including chronological comments, fetched QA GitHub test cases in `qaTargets`, and user-confirmed clarifications) asked for that are missing or partial—verifying that no `"source": "qa"` scenario was omitted or implemented wrongly—plus multi-branch behavioral unit-test coverage for those requested requirements where locally runnable. Cross-check each passed `feature_list.json` item `#k` against its per-item recorded proof in `runtimeE2eGate.verifiedItems[k]` (`observedUiTexts`, `expectTexts`, `command`) and `buildTestGate.verifiedItems[k]` (`command`) from `feature-list.mjs --mode=show --repo .`; revoke any unverified or mismatched item via `--failed-indices <k>` (`FAIL`). **Never** fail a change for an unstated technical wish, speculative edge-case gold-plating, a pre-existing limitation in shared base infrastructure that existing sibling callers already use, or solely because an `"ai-e2e"` scenario was verified via running-app execution rather than committed as a new cross-screen automated E2E test file (unless existing repo standards in that module require one).
  2. **(b) Unrequested behavior (`Scope Creep` → `FAIL`):** Behaviour in the diff that wasn't asked for by the originating spec—such as unrelated opportunistic refactors or code written only for self-invented `"ai-supplement"` / `"ai-e2e"` `feature_list.json` items outside the spec (whereas propagating an in-scope requirement through its affected references, types, and examples per `Redesign from First Principles`, or isolating it so existing consumers stay unchanged, is valid integration; if `feature_list.json` contained an out-of-scope self-invented item, instruct the Coordinator to revert the unrequested code and re-run `feature-list.mjs --mode=init` trimmed strictly to the originating spec).
  3. **(c) Wrong implementation, Consumer Regression & Chesterton's Fence (`FAIL`):** Requirements the spec asked for that look implemented but behave wrongly; any change that leaves existing consumers or baseline behavior worse than base (e.g., mutating a shared module, view, route, or default in place so unrequested existing callers change behavior); or any unrequested deletion of **out-of-scope** legacy null checks, `try/catch`, fallback guards, or legacy comments, reformatting untouched code, or breaking callers unnecessarily (whereas cleanly removing **in-scope** dead branches/comments superseded by the ticket's new logic after checking `sf-why` is valid `Subtract Before You Add`).
  4. **(d) Figma Dual-Gate Audit (when `figmaGates` / `.audit/<issue>/figma-*` exists):** Read every `<figmaDir>/dual_gate_report.json` (`failures[]` raw JSON — never trusting author or Coordinator prose!), `raw_v1.json`, and `component_registry.json`. If `dual_gate_report.json` is missing or stale, or if ANY residual `[FAIL]` entry is a real layout, missing-shell, icon, size, padding, color, or missed-prop defect, stamp `## Spec Verdict: FAIL`; `PASS_WITH_NOTES` (`--mode=figma-review`) is enforced in code strictly for registered `repoComponents` / non-missing cross-font metrics when `viewportAspect === 0`, `customNonText === 0`, `nonTextTiles === 0`, and zero `[Text:Missing]` / `[1.Presence]` failures exist—ONLY then run:
     ```bash
     node .audit/.runtime/scripts/feature-list.mjs --mode=figma-review --repo . --figma-dir <figmaDir> --verdict PASS_WITH_NOTES --summary "<per-item reason>" [--committed-only]
     ```
- If an active `feature_list.json` run exists (`feature-list.mjs --mode=show` returned `ok: true`), execute the binding signoff command before returning (which automatically revokes `"passes": false` on any `--failed-indices`):
  ```bash
  node .audit/.runtime/scripts/feature-list.mjs --mode=review --repo . --reviewer spec --verdict PASS|FAIL [--failed-indices 1,3] --summary "<1-line reason>"
  ```
- Output (`<= 300` words) starting with `## Spec Verdict: PASS` or `## Spec Verdict: FAIL`, item verdicts, and exact `file:line` fix/rollback instructions.

#### Standards Sub-Agent Brief
- Inspect `git diff <fixed-point>...HEAD`, `final-diff-audit.mjs`, `memory-engine.mjs --mode=recall-session`, and **read representative existing same-kind sibling files on `<fixed-point>` in every touched layer** (production, config/dependencies, and test directories; search across the repository when auditing whether newly hand-rolled helpers, UI components, or mechanisms reinvent existing repo infrastructure, and use `git log` only as a fallback when same-kind siblings conflict on legacy vs. current style).
- For changed tests, independently select representative baseline sibling examples of the same kind in the same test directory/source set of the affected module. Compare layer seam (what is real vs. mocked in that suite), naming, test bases, setup, fixtures/helpers (including resource/string lookup), async handling, and assertions. Any unexplained divergence from an established convention shared by sibling tests in that directory/source set is a **Tier A Hard Violation (`FAIL`)**; on `PASS`, cite the sibling example paths and confirm alignment. If no local example exists in that test directory/source set, state that and identify any fallback; a different module's or different test source set's style alone is not a violation.
- Audit against **Step 3** above: any **Tier A** breach (recorded memory/standards, established sibling-file repository conventions & mechanisms, or seam/boundary/test authenticity) is a **Hard Violation** requiring `verdict: FAIL`; **Tier B** Fowler smells are reported only as non-blocking **Judgment Notes** (suppressed whenever Tier A repo precedent endorses the pattern). Skip anything compiler/linter tooling already enforces automatically.
- If an active `feature_list.json` run exists, execute the binding signoff command before returning:
  ```bash
  node .audit/.runtime/scripts/feature-list.mjs --mode=review --repo . --reviewer standards --verdict PASS|FAIL --summary "<1-line reason>"
  ```
- Output (`<= 350` words) starting with `## Standards Verdict: PASS` or `## Standards Verdict: FAIL`, separating **Hard Violations** (Tier A — must fix before PR, citing `file:line` + repo precedent) from non-blocking **Judgment Notes** (Tier B baseline smells only).

### 5. Aggregate side by side

Present `## Spec` and `## Standards` findings separately without merging or reranking across axes:
- Code that follows every local standard but implements the wrong behavior → **Standards PASS, Spec FAIL.**
- Code that satisfies the ticket but pollutes constructors, reinvents existing repo infrastructure, or fakes unit tests → **Spec PASS, Standards FAIL.**

End with a one-line summary reporting total findings per axis and the worst issue within each axis (if any), without picking a single winner across axes.
