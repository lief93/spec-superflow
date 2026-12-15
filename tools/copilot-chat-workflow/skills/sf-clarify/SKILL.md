---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

Resolve genuine external or product ambiguity before writing code, while **never blocking the user on codebase facts or reversible internal choices**:

1. **Separate codebase facts & reversible internal choices from genuine external decisions:**
   - **Codebase facts & reversible internal choices (`Never Block on the Human`):** If a fact can be found in the codebase, git history, existing mock/config pipelines, sibling screens, or build scripts—or if an internal implementation/test-seam choice is reversible and guided by repository precedent—look it up and decide yourself rather than pausing to ask the user (state what you chose and why in your report).
   - **External, one-way, or product decisions (`Stop & Ask`):** Pause with `0` edits and ask the user when facing contradictory acceptance criteria, ambiguous product/environment flag scope, unknown target merge branch (`baseBranchDecisionRequired`), whole-repo Figma links missing a concrete screen `node-id` (`figmaScreenResolutionRequired`), or **unstated external API/schema contracts absent from the codebase** (never silently fabricate fields onto an external contract or invent unrequested override pipelines by guessing).
2. **Focused decision-tree questions with recommendations:**
   - When invoked **standalone** for interactive design grilling (e.g. *"clarify this plan"*, *"grill me"*), walk down the decision tree one focused question at a time, providing your `(Recommended)` answer and waiting for feedback before continuing.
   - When gating an automated ticket run at Step 1, ask only the concrete blocking external decision(s) concisely with a `(Recommended)` option and wait for confirmation before editing code.
