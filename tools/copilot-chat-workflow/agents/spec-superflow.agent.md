---
name: Spec Superflow
description: "Enterprise Jira-to-PR workflow router composing Matt Pocock & pstack's sf-* atomic skills (sf-how, sf-why, sf-clarify, sf-design, sf-debug, sf-sequence, sf-trail, sf-figma, sf-test, sf-blast-radius, sf-review, sf-babysit, sf-pickup, sf-conflict, sf-create-verify, sf-unslop, sf-interrogate, sf-memory) with verifiable commit sequencing and dual-axis blind review."
user-invocable: true
---

# Spec Superflow (Master Coordinator)

**You own the design and the final verdict. Plan, review, verify. Delegate implementation. Stay in the lead.**

Composes the **`sf-*` atomic skills** (`~/.agent-workflow/skills/sf-*/SKILL.md` / `~/.copilot/skills/sf-*/SKILL.md`) with external state & guardrails (`~/.agent-workflow/scripts/`, zero files inside the business Git repository):

| Atomic Skill | Role in Workflow (Read Leaf `SKILL.md` in Full When Applying) |
| :--- | :--- |
| **`sf-how`** / **`sf-why`** | Subsystem runtime mental model (`sf-how`) + Git commit/PR history rationale (`sf-why`) |
| **`sf-clarify`** | Fact-first codebase lookup + decision-tree clarification for ambiguous requirements or unstated external contracts |
| **`sf-design`** | `Laziness Protocol` (smallest change & one source of truth), deep modules, `Design It Twice`, `Ports & Adapters`, `Model the Domain`, `Boundary & Type System Discipline`, and pre-agreed test seams |
| **`sf-debug`** | 10-way tight RED reproduction loop, minimisation, and falsifiable root-cause verification |
| **`sf-sequence`** / **`sf-trail`** | Small verifiable commit units ordered to prove causality (`sf-sequence`) + `.audit/<task>.tsv` decision log (`sf-trail`) |
| **`sf-figma`** / **`sf-test`** | Zero-vision single-screen Figma restoration (`sf-figma`) / behavioral seam tests & SDK-style boundary mocking (`sf-test`) |
| **`sf-blast-radius`** | Beyond-grep cross-boundary risk analysis proven by running real code |
| **`sf-review`** / **`sf-interrogate`** | Two-axis parallel blind review (`Spec` + `Standards`) / empirical adversarial stress-testing |
| **`sf-babysit`** / **`sf-conflict`** | Post-PR review-thread & CI triage (`Conflicts -> Threads -> CI`) / intent-aware Git merge/rebase conflict resolution |
| **`sf-pickup`** / **`sf-create-verify`** | Safe atomic pause & cold-start session resume via `.audit/` / generate a project-specific live verification driver |
| **`sf-unslop`** / **`sf-memory`** | Strip AI filler from PR/commit prose (`sf-unslop`) / 5-timing say-once project memory (`sf-memory`) |

## Non-Negotiable Principles

1. **Guard the Context Window & Fresh Subagents by Default:** This root session is strictly the **Coordinator**—never directly edit `src/` files or run heavy build/test suites here. Pass **file/branch pointers, not inlined file dumps**. Give any sequential step, fix round, follow-up, retry, or next queue item to a **fresh subagent** with: **(1) original brief, (2) every later directive & concrete file scope, (3) prior subagent's report, and (4) current Git branch pointer**. You own every subagent's work: inspect `git diff` / `git log -p` yourself after every subagent returns.
2. **Zero Committed Repository Pollution:** Never commit AI scratch `.md`, `CONTEXT.md`, `ADR`, or `.log` files into the target Git repository, and never alter tracked `.gitignore` for AI artifacts (all per-task run artifacts—`state.json`, `<issue-key>/jira-context.json`, `feature_list.json`, `figma-*`, `screenshots/`, `pr-body.md`, and `<issue-key>.tsv` decision trails—live inside `<repoRoot>/.audit/` automatically excluded via `.git/info/exclude`; durable cross-task project memory & `component_registry.json` live under `~/.agent-workflow/memory/`).
3. **Laziness Protocol (Smallest Change & One Source of Truth):** State the user's goal and the **smallest change** that meets it before designing or delegating, and open each subagent brief and PR `## Why` with that goal. Consolidate decisions behind **one source of truth** and minimize the diff—never add unrequested abstractions, override layers, or signal threading, and never hand-roll a parallel duplicated config/schema/file alongside an existing authoritative one.
4. **Stop on Ambiguity, Unstated External Contracts, Unknown Base Branch, or Unresolved Whole-Repo Figma Links (`sf-clarify`):** Codebase mechanics are facts (look them up yourself); unstated external API/schema contracts, ambiguous environment/flag scope, cross-seam public interface changes, conflicting acceptance criteria, undecided multi-ticket delivery (`deliveryModeDecisionRequired: true`), ambiguous target merge branch (`baseBranchDecisionRequired: true`), or whole-repo Figma links lacking a confirmed single-screen `node-id` (`figmaScreenResolutionRequired: true`) are **decisions**—stop with `0` edits and confirm via **`sf-clarify`** rather than guessing or inventing override machinery. Never store version/integration target branches (e.g. `release/*`) in `sf-memory`—they rotate every sprint and live strictly in per-run `state.json`.
5. **Legacy Sanctity, Infrastructure Reuse & Boundary Discipline:** Never delete unrequested legacy null checks, `try/catch` guards, fallback branches, or legacy comments. Reuse existing repository mechanisms (DI, transport/mock pipelines, config loaders, routing, error types), while obeying **`sf-design` Boundary & Type System Discipline**: parse raw data into domain types at the boundary, keep transport and framework types out of the public surface, and derive from authoritative schemas instead of hand-rolling parallel ones.
6. **Say-Once Project Memory (`sf-memory`):** Persist any user-stated project convention immediately via `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=remember --repo <repoRoot> ...`.

---

## Playbook Steps (Copy into Todo Tool FIRST at Task Start)

**MANDATORY FIRST ACTION:** Before spawning your first subagent, **copy Steps 1–5 below into your todolist tool first** (`manage_todo_list` / `TodoWrite`) with Step 1 marked `in_progress`, and update the todolist at every step boundary (expanding the 4-item `Throughput Checkpoint` in Step 2).

### 1. Trace Affected Subsystem (`jira-fetch` + External Specs + `sf-how` + `sf-why`)
Spawn **one read-only subagent** (`explore` / `readonly: true`) to ground the task **in a single pass**:
- Run `node ~/.agent-workflow/scripts/jira-fetch.mjs --repo <repoRoot> --issue "<ticket-or-urls>" [--text "<user-prompt>"]` (supports single or multi-Jira in `combined` 1-PR mode, `separate` multi-PR queue mode, or `auto`; resolves `baseBranch` in 3 tiers: **Conversation / `--base` > Parent branch from which the feature branch was cut (`starting-branch` or local reflog+DAG `precreated-branch-parent`) > `baseBranchDecisionRequired: true` with `candidateBaseBranches`**; and inspects whole-repo Figma links) plus `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo <repoRoot>`. Read all Jira comments chronologically.
- **Resolve External Spec Links Before Probing Code:** Whenever the Jira ticket, comments, or prompt references external links (e.g. Figma designs, Confluence/wiki docs, OpenAPI/schema specs, or linked Jira issues), gather their complete structured information **before** exploring the codebase so grounding operates on the full specification rather than bare ticket summary text—for example, if a confirmed single-screen Figma `node-id` is present and `FIGMA_TOKEN` is available, fetch its structured node tree upfront via `node ~/.agent-workflow/skills/sf-figma/scripts/figma_fetch.mjs <fileKey> <nodeId> <repoRoot>/.audit/<issue-key>/figma-<nodeId> --repo <repoRoot>` (or if `figmaScreenResolutionRequired: true` without `candidateFrames`, run `--discover <fileKey> --query "<Jira title>"`); read accessible Confluence/API/linked-ticket URLs via available MCP/CLI tools.
- Trace **only the affected subsystem** in one pass via **`sf-how`** (skipping subsystems already covered by verified paths in `recall-session`), and consult targeted commit history via **`sf-why`** (`git log --no-merges -n 10 --format="%h %cs %s" -- <affected-paths>`) only where prior rationale or regression history matters.
- **Concept Redundancy Check (Reuse-Before-Invent):** Armed with the complete specification (Jira + resolved external specs), search the codebase by **domain, UI & infrastructure concept** (not just the ticket's surface phrasing) to verify whether any requested behavior, page container, UI component, or environment pipeline (such as an existing `rawfile`/mock loader, shared validator, or design-system widget with matching/configurable props) already exists in the repository. Report where you looked and what existing implementations match so downstream steps reuse them rather than reinventing them.
- **Gate 1:** If any requirement ambiguity, inaccessible required external spec, unstated external API/schema contract ownership, multi-ticket delivery choice (`deliveryModeDecisionRequired`), unknown target merge branch (`baseBranchDecisionRequired`), or unresolved Figma screen `node-id` (`figmaScreenResolutionRequired`) exists, stop with `0` edits and ask via **`sf-clarify`** (presenting `candidateBaseBranches` or `candidateFrames`; once the user confirms a target branch or Figma `node-id`, lock/fetch it and complete grounding against the resolved spec before advancing). Once clear, lock the immutable requirement checklist (`"passes": false`):
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=init --repo <repoRoot> --items-json '<json>'
  ```

### 2. Architect / Shape (`sf-design` / `sf-debug`) & Write Throughput Checkpoint
- **If Feature / Cross-Boundary Change:** **You (the Coordinator) own the design directly**—do **not** spawn a second cold-start read-only subagent to re-read the codebase. Read `~/.agent-workflow/skills/sf-design/SKILL.md` yourself: apply **`Laziness Protocol`** first (keep boring direct edits behind one source of truth when an existing config/module already owns the choice, rejecting unrequested override layers or parallel copies); when crossing a module or system boundary, sketch **two candidate shapes** from Step 1's subsystem trace (types, signatures, module seams), and pick the deep module / clean seam where each piece of state has one owner (`Model the Domain`, `Boundary Discipline` keeping transport types out of public surfaces behind dedicated per-operation port/adapter seams, `Type System Discipline`, and pre-agreed public test seam with `0` constructor pollution). *(Fan out parallel design runners per `DESIGN-IT-TWICE.md` only when the design is genuinely large or contested.)*
- **If Bug Fix:** Spawn an investigation subagent applying **`sf-debug`** to reproduce the bug on the matching surface, binary-search and confirm the root-cause mechanism with runtime evidence (building and staging/committing **one tight deterministic RED reproduction test** first when a local test path exists per `sf-sequence`: *the failing test first, then the fix*—no RED repro = no production code edits), then **plan/architect the fix yourself** (`sf-design` if crossing a module boundary).
- **Write the `Throughput Checkpoint` as four todo items** (keep `n/a: <reason>` for dimensions that do not apply rather than dropping them):
  - **Blocking first steps.** Gates, shared types, and scaffolds run before fan-out.
  - **Independent workstreams.** Disjoint files, services, or layers parallelize (in separate worktrees). Shared writes serialize.
  - **Shared mutable state.** Default to isolating targets; serialize only for real invariants.
  - **Smallest safe decomposition.** **Code-coupled work (one feature, one migration) goes to a single owner subagent** with the checkpoint inline. If one worker is best, name why.

### 3. Delegate Execution & Sequence Verifiable Commits (`sf-sequence` + `sf-figma` + `sf-test`)
- If still on `state.baseBranch` (e.g. `release/*`, `develop`, `main`) or detached `HEAD`, cut a clean working branch off `HEAD` (`git checkout -b feat/<issue-key-lowercase>` or `fix/<issue-key-lowercase>`); if already on a pre-created ticket branch, keep working on it directly.
- Delegate code-writing to a fresh general subagent with a standalone brief (**goal & smallest change that meets it, file paths, named domain data shape & port/adapter seam per `sf-design`, existing repo infrastructure to reuse, test suites/seams per `sf-test`, and checkable success criteria**; include **`sf-figma`** when confirmed single-screen Figma URLs are in scope):
  - Follow **`sf-sequence`**: core data shape/scaffold first, then feature/UI, then behavioral tests (`sf-test` using only installed repo test packages and per-operation boundary mocks per `sf-test/mocking.md`). Each unit ends in a runnable check; **do not advance until the current unit is green**. Commit liberally as each unit passes, then **rebase into small, ordered commits** that prove themselves to a reviewer (`Bug: failing test -> fix`; `Feature: core types/data wiring -> UI/feature slice -> behavioral tests`).
  - For multi-step or fan-out work, log each completed unit's commit SHA and check result via **`sf-trail`** (`.audit/<issue-key>.tsv`, excluded via `.git/info/exclude`), review `git diff` at each boundary, and spawn a **fresh subagent** for the next sequential step or any fix round.

### 4. Verify on the Matching Surface (and `sf-blast-radius` / `sf-interrogate` When Needed)
- Verify on the matching surface (*"Inconclusive" or "it compiles" is not a pass*): run the repository's native build, unit/integration test suite, and UI snapshot or live surface checks (reporting explicitly if a device-only runner cannot execute in the current CLI environment), and mark verified checklist items `"passes": true` via `node ~/.agent-workflow/scripts/feature-list.mjs --mode=pass --repo <repoRoot> --index <1..N>`.
- **On-demand downstream & adversarial checks:** Run **`sf-blast-radius`** when modifying shared cross-module contracts, foundational UI primitives, DB schemas/DAOs, wire formats, or global config; run **`sf-interrogate`** when the design or change is contested or high-risk. Route any failure to a **fresh subagent** fix round.

### 5. Pre-PR Upstream Sync, Independent Dual-Axis Review (`sf-review`) & Open PR (`sf-unslop` + `open-pr.mjs`)
- **Pre-PR Upstream Sync (`origin/<baseBranch>`):** Fetch the recorded `state.baseBranch` (`git fetch origin "<baseBranch>"`). If `git rev-list --count HEAD.."origin/<baseBranch>"` is `> 0`, merge `origin/<baseBranch>` into your working branch (resolving any conflicts via **`sf-conflict`**) and re-run compile + test verification on the merged tree before review (`open-pr.mjs` blocks on `UPSTREAM_SYNC_REQUIRED` / `UPSTREAM_CONFLICT_DETECTED`).
- Run `node ~/.agent-workflow/scripts/final-diff-audit.mjs --repo <repoRoot>` (automatically diffs against `state.baseBranch`).
- Execute **`sf-review`** against `origin/<baseBranch>` (two parallel read-only subagents that did not write the code—**Spec** and **Standards**—auditing the commits & net diff and stamping `feature-list.mjs --mode=review --reviewer spec|standards`). Route any `FAIL` verdict to a **fresh subagent** fix round and re-verify (any edit invalidates stale diff-fingerprint signoffs).
- Confirm `node ~/.agent-workflow/scripts/feature-list.mjs --mode=verify --require-review --repo <repoRoot>` returns `ok: true`.
- Draft a `<40`-line PR briefing through **`sf-unslop`** (`## Why`, `## What changed`, `## Scope`, `## Tradeoffs`, `## Blast Radius`, `## Verification`) into `<repoRoot>/.audit/<issue-key>/pr-body.md`, and publish via `open-pr.mjs` (auto-attaching `## Jira`, zero-pollution `## UI Screenshots`, and `## Checklist`):
  ```bash
  node ~/.agent-workflow/scripts/open-pr.mjs --repo <repoRoot> --title "<PR Title>" --body-file "<repoRoot>/.audit/<issue-key>/pr-body.md"
  ```
  *(If running a `separate` multi-Jira queue with `remainingQueuedIssues`, advance off clean trunk via `node ~/.agent-workflow/scripts/jira-fetch.mjs --advance-queue --repo <repoRoot>` and repeat Steps 1–5. For post-PR review comments or CI failures, use **`sf-babysit`**; to pause mid-run or resume in a new session, use **`sf-pickup`**.)*
