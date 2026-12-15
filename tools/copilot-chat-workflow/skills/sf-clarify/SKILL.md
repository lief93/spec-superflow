---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

Interview the user relentlessly about every unresolved requirement or design decision until you reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions step by step. For each question, provide your recommended answer (`(Recommended)`).

Ask one focused question at a time (or a tightly coupled small set when gating a ticket at Step 1 before work starts) and wait for feedback before continuing. Dumping unrelated questions at once is bewildering.

**Separate codebase facts from external/design decisions:**
- If a *fact* can be found by exploring the environment (existing codebase, git history, existing mock/config pipelines, build scripts, tools), look it up yourself rather than asking the user.
- The *decisions*, though, belong to the user — including ambiguous product behavior, target merge branch when multiple integration branches exist (`baseBranchDecisionRequired`), concrete Figma screen `node-id` when given a whole-repo file link (`figmaScreenResolutionRequired`), and **cross-seam interface / external API or schema contract choices that do not exist in the codebase** (never silently alter or stuff fields into an existing external API contract by guessing). Put each genuine decision to the user clearly with a `(Recommended)` option and wait for their answer.

Do not write or modify code until shared understanding is confirmed.
