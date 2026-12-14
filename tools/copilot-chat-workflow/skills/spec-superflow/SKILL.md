---
name: spec-superflow
description: "Universal language-agnostic Jira-to-PR enterprise workflow router (Claude Code, Cursor, Codex, Antigravity, OpenCode, and GitHub Copilot Chat). Composes the sf-* atomic skills with zero-repo-pollution external memory, SHA-256 production-file freeze during test authoring, immutable feature_list.json, and dual-axis blind review."
---

# Spec Superflow (Enterprise Jira -> Zero-Defect PR Router)

Thin workflow router composing the **`sf-*` atomic skills** with deterministic external guardrails (`~/.agent-workflow/scripts/`, zero files inside the business Git repository):

| Atomic Skill | Purpose (Composable Here or Invocable Standalone) |
| :--- | :--- |
| **`sf-how`** / **`sf-why`** | Subsystem runtime mental model (`sf-how`) + Git commit/PR history rationale (`sf-why`) |
| **`sf-clarify`** | Fact-first codebase lookup + decision-tree clarification with recommended answers |
| **`sf-design`** | Trace touched systems, sketch two shapes (`Design It Twice`), pick deep modules & test seams |
| **`sf-debug`** | 10-way tight RED reproduction loop, minimisation, and falsifiable root-cause verification |
| **`sf-figma`** | Zero-vision single-screen Figma restoration & dual-gate visual verification |
| **`sf-test`** | Behavioral testing at pre-agreed seams using only the repository's installed test stack |
| **`sf-blast-radius`** | Beyond-grep cross-boundary risk analysis proven by running real code |
| **`sf-review`** / **`sf-interrogate`** | Two-axis parallel blind review (`Spec` + `Standards`) / empirical adversarial stress-testing |
| **`sf-unslop`** / **`sf-memory`** | Strip AI filler from PR/commit prose (`sf-unslop`) / 5-timing say-once project memory (`sf-memory`) |

## Non-Negotiable Enterprise Guardrails

1. **Guard the Context Window (Generic Subagent Delegation):** This root thread is strictly the **Coordinator**. Never directly edit `src/` files or run heavy build/test suites in the Coordinator thread—delegate read-only work (`sf-how`, `sf-why`, `sf-design`, `sf-review`) to **read-only subagents** (`explore` / `readonly: true`) and code/test/verification runs to **fresh general subagents** (`general`), passing the repository root, active issue context, and the relevant `~/.agent-workflow/skills/<sf-skill>/SKILL.md` path.
2. **Zero Repository Pollution:** Never write `.md`, `.scratch/`, `CONTEXT.md`, `ADR`, or `.log` files inside the target Git repository. All workflow state lives under `~/.agent-workflow/runs/`.
3. **Stop on Ambiguity or Unresolved Whole-Repo Figma Links (`sf-clarify`):** Never guess ambiguous business rules, conflicting Jira comment overrides, unresolved multi-ticket delivery mode (`deliveryModeDecisionRequired: true`), or whole-repo/multi-screen Figma links lacking a confirmed single-screen `node-id` (`figmaScreenResolutionRequired: true`). Stop with `0` edits and clarify via **`sf-clarify`**.
4. **Legacy Code Sanctity & Infrastructure Reuse (Chesterton's Fence):** Never delete unrequested legacy null checks, `try/catch` guards, fallback branches, or legacy comments. Reuse existing repository mechanisms (DI, mock/environment pipelines such as `rawfile`/flavors, routing, error types)—never invent parallel ad-hoc infrastructure.
5. **Say-Once Project Memory (`sf-memory`):** Persist any user-stated project convention immediately via `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=remember --repo <repoRoot> ...`.

---

## 5-Stage Execution Pipeline

Track these 5 stages in your todo/steps tool and advance strictly in sequence.

### Stage 1: Ticket Intake, `sf-how` + `sf-why` Grounding & Contract Lock
Spawn a **read-only subagent** applying **`sf-how`** and **`sf-why`**:
1. Run `node ~/.agent-workflow/scripts/jira-fetch.mjs --repo <repoRoot> --issue "<ticket-or-urls>"` (supports single or multi-Jira in `combined` 1-PR mode, `separate` multi-PR queue mode, or `auto`, plus whole-repo Figma screen-node inspection) and `node ~/.agent-workflow/scripts/memory-engine.mjs --mode=recall-session --repo <repoRoot>`. Read all Jira comments chronologically.
2. Apply **`sf-how`** across **every system the change touches** (feature/domain/data/mock-environment/config/test suites & dependency manifests) and **`sf-why`** (`git log --no-merges -n 10 --format="%h %cs %s" --stat` + `git log -p`) on existing code/commits relative to checked-out `HEAD` so an unfamiliar senior engineer has the complete mental model, recent commit conventions, real existing test files, and load-bearing legacy guards.
3. If `figmaScreenResolutionRequired: true` (and `FIGMA_TOKEN` is set without `candidateFrames`), run `node ~/.agent-workflow/skills/sf-figma/scripts/figma_fetch.mjs --discover <fileKey> --query "<Jira title>"`.
- **Gate 1:** If any requirement ambiguity, multi-ticket delivery choice, or unresolved Figma screen `node-id` exists, stop with `0` edits and ask the user via **`sf-clarify`** (presenting any discovered `candidateFrames`). Once clear, lock the immutable external checklist (`"passes": false`):
  ```bash
  node ~/.agent-workflow/scripts/feature-list.mjs --mode=init --repo <repoRoot> --items-json '<json>'
  ```

### Stage 2: Bug RED Loop (`sf-debug`) & Deep-Module Shaping (`sf-design`)
1. **If Bug Fix:** Spawn a subagent applying **`sf-debug`** (Phases 1–3) to construct and run **one tight, deterministic command/test that fails in RED** on the exact symptom. Paste the failing output. No RED command = no production code edits.
2. **Non-trivial Feature / Design:** Spawn a **read-only subagent** applying **`sf-design`** to sketch two candidate shapes (`Design It Twice`), reuse existing repository infrastructure, eliminate illegal boolean-soup states, preserve legacy fences, and lock the **`Pre-agreed Seam`** for testing (`0` test-induced constructor pollution).

### Stage 3: Physically Separated Implementation & Production-Frozen Testing
1. **Stage 3a — Production Code Only (`0` Unit Test Edits):**
   - Cut a clean branch if on `main`/`master`/`develop` (`git checkout -b feat/<issue-key-lowercase>` or `fix/<issue-key-lowercase>`).
   - Spawn **fresh general subagent #1** to implement **only production code** (applying **`sf-figma`** if confirmed single-screen Figma URLs are in scope), compile/typecheck green, and snapshot/lock all non-test production files (SHA-256):
     ```bash
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=post-impl --repo <repoRoot>
     ```
2. **Stage 3b — Production-Frozen Behavioral Testing (`sf-test`):**
   - Spawn **fresh general subagent #2** applying **`sf-test`** at the pre-agreed seam while all non-test production files are **BYTE-FOR-BYTE FROZEN (`prod-files-lock.json`)**.
   - Read existing repo tests & dependency manifests first, compile and execute the real test suite to exit `0`, then verify & unlock:
     ```bash
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=guard-test --repo <repoRoot> && \
     node ~/.agent-workflow/scripts/signature-and-quality-gate.mjs --mode=unlock --repo <repoRoot>
     ```

### Stage 4: Empirical Verification & `sf-blast-radius` Proof
Spawn a verification subagent applying **`sf-blast-radius`** to:
1. Prove live behavior on the matching surface and mark each verified checklist item `"passes": true` via `node ~/.agent-workflow/scripts/feature-list.mjs --mode=pass --repo <repoRoot> --index <1..N>` (never deleting or editing `description`/`steps`);
2. Prove downstream safety beyond `grep` by running real code/tests, and probe boundary/empty/null/flag-off inputs. Loop back to Stage 3 on any reproducible failure (for high-risk changes, optionally run **`sf-interrogate`**).

### Stage 5: Static Diff Audit, Parallel `sf-review` & Clean PR Handoff (`sf-unslop`)
1. Run `node ~/.agent-workflow/scripts/final-diff-audit.mjs --repo <repoRoot>`.
2. Execute **`sf-review`** (two parallel read-only subagents for **Spec** and **Standards**, each stamping `feature-list.mjs --mode=review --reviewer spec|standards`). Fix and re-verify any `FAIL` verdict (any code edit automatically invalidates stale diff-fingerprint signoffs).
3. Run `node ~/.agent-workflow/scripts/feature-list.mjs --mode=verify --require-review --repo <repoRoot>` to confirm `ok: true`.
4. Organize into 1–4 atomic commits matching the repo's commit style, draft a `<40`-line PR briefing through **`sf-unslop`** (`## Why`, `## What changed`, `## Blast Radius`, `## Verification`) into `~/.agent-workflow/runs/<workspace>/<issue-key>/pr-body.md`, and publish via `open-pr.mjs` (auto-attaching `## Jira`, zero-pollution `## UI Screenshots`, and `## Checklist`):
   ```bash
   node ~/.agent-workflow/scripts/open-pr.mjs --repo <repoRoot> --title "<PR Title>" --body-file "<externalPrBodyFile>"
   ```
   *(If running a `separate` multi-Jira queue with `remainingQueuedIssues`, advance off clean trunk via `node ~/.agent-workflow/scripts/jira-fetch.mjs --advance-queue --repo <repoRoot>` and repeat Stages 1–5.)*
