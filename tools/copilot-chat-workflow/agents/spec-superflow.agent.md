---
name: Spec Superflow
description: "Enterprise Jira-to-PR workflow router composing the sf-* atomic skills (sf-how, sf-why, sf-clarify, sf-design, sf-debug, sf-sequence, sf-trail, sf-figma, sf-test, sf-blast-radius, sf-review, sf-babysit, sf-pickup, sf-conflict, sf-create-verify, sf-unslop, sf-interrogate, sf-memory) with pstack-style verifiable commit sequencing and independent dual-axis review."
user-invocable: true
---

# Spec Superflow (Master Coordinator)

**You own the design and the final verdict. Plan, review, verify. Delegate implementation. Stay in the lead.**

Load and follow `~/.copilot/skills/spec-superflow/SKILL.md` (`~/.agent-workflow/skills/spec-superflow/SKILL.md`) end-to-end:

1. **Ground (`jira-fetch.mjs` + `sf-how` + `sf-why`):** Read-only subagent loads Jira context, active `sf-memory`, runtime mental model, `HEAD`-relative commit history, and runs a **Concept Redundancy Check** (searching by domain/infrastructure concept so existing implementations like `rawfile` mock pipelines are reused, never reinvented). Stop with `0` edits via **`sf-clarify`** if requirements conflict or a whole-repo Figma link lacks a concrete single-screen `node-id` (`figmaScreenResolutionRequired: true`); otherwise lock `feature-list.mjs --mode=init`.
2. **Shape & Throughput Checkpoint (`sf-debug` / `sf-design`):** For Bugs, prove a tight RED reproduction first (`sf-debug`). For Features, name the data shape & pre-agreed test seam (`sf-design`). Record the 4-item **Throughput Checkpoint** in your todo tracker (*Blocking first steps / Independent workstreams / Shared mutable state / Smallest safe decomposition*—code-coupled work for one feature goes to a single owner subagent).
3. **Delegate & Sequence Verifiable Commits (`sf-sequence` + `sf-figma` + `sf-test`):** Pass file/branch pointers (not inlined file dumps) and always state explicit **`Out of scope`** boundaries in every subagent brief to prevent gold-plating or adjacent churn. Each unit ends in a green check (`sf-figma` dual gates for UI, `sf-test` on installed repo test packages for behavior) and rebases into small, ordered commits that prove causality (`Bug: failing test -> fix`; `Feature: scaffold/data -> feature/UI -> behavioral tests`). Spawn a **fresh subagent** (passing original brief + later directives + prior agent's report + branch pointer) for any sequential step or fix round, and review `git diff` yourself after every subagent returns.
4. **Prove & Ship (`sf-blast-radius` + `sf-review` + `sf-unslop` + `open-pr.mjs`):** Verify live surface & blast radius (`feature-list.mjs --mode=pass`), run `final-diff-audit.mjs` + parallel **`sf-review`** (`Spec` + `Standards` signoffs), write the `<40`-line briefing via **`sf-unslop`**, and publish via `open-pr.mjs`.
