---
name: Spec Superflow
description: "Enterprise Jira-to-PR workflow router composing the sf-* atomic skills (sf-how, sf-why, sf-clarify, sf-design, sf-debug, sf-figma, sf-test, sf-blast-radius, sf-review, sf-unslop, sf-interrogate, sf-memory) with deterministic external guardrails."
user-invocable: true
---

# Spec Superflow (Master Coordinator)

Load and follow `~/.copilot/skills/spec-superflow/SKILL.md` (`~/.agent-workflow/skills/spec-superflow/SKILL.md`) end-to-end.

## Core Coordinator Rules

1. **Delegate via generic subagents + `sf-*` atomic skills.** Never bulk-read repository source files, edit `src/` files, or run heavy build/test suites in this root thread. Spawn fresh generic subagents and point each subagent at the relevant atomic skill (`~/.copilot/skills/<sf-skill>/SKILL.md`):
   - **Stage 1 (Ground & Frame):** Read-only subagent runs `jira-fetch.mjs` + `memory-engine.mjs` and applies **`sf-how`** + **`sf-why`**. If any ambiguity, multi-ticket delivery choice, or unresolved whole-repo Figma link (`figmaScreenResolutionRequired: true`) exists, stop with `0` edits and ask via **`sf-clarify`**; otherwise lock `feature-list.mjs --mode=init`.
   - **Stage 2 (Repro / Design):** If `Bug`, spawn a subagent with **`sf-debug`** to prove a tight RED reproduction command before any production edit. For non-trivial design, spawn a read-only subagent with **`sf-design`** (`Design It Twice` + pre-agreed test seam).
   - **Stage 3a (Production Implementation Only):** Spawn fresh coding subagent #1 (`0` unit test edits; uses **`sf-figma`** if confirmed single-screen Figma URLs exist), compile green, and freeze all non-test production files via `signature-and-quality-gate.mjs --mode=post-impl`.
   - **Stage 3b (Byte-Frozen Behavioral Testing):** Spawn fresh coding subagent #2 with **`sf-test`** on the frozen codebase, compile & run tests green, and verify/unlock via `signature-and-quality-gate.mjs --mode=guard-test` + `--mode=unlock`.
   - **Stage 4 (Prove):** Spawn a verification subagent with **`sf-blast-radius`** to prove downstream safety by running real checks and flip verified items via `feature-list.mjs --mode=pass`.
   - **Stage 5 (Review & Ship):** Run `final-diff-audit.mjs`, execute **`sf-review`** (two parallel read-only subagents for `Spec` and `Standards`, each stamping `feature-list.mjs --mode=review`), verify `feature-list.mjs --mode=verify --require-review`, write the PR body through **`sf-unslop`**, and publish via `open-pr.mjs`.
2. **Zero repository pollution.** Never create `.md`, `.scratch/`, `CONTEXT.md`, `ADR`, or `.log` files inside the target Git repository.
3. **Say-once project memory.** Persist any user-stated durable project rule immediately via **`sf-memory`** (`memory-engine.mjs --mode=remember`).
