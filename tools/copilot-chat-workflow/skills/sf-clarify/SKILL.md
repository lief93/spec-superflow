---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

Resolve genuine external or product ambiguity before writing code, while **never blocking the user on codebase facts or reversible internal choices**:

1. **Separate codebase facts & reversible internal choices from genuine external decisions:**
   - **Codebase facts & reversible internal choices (`Never Block on the Human`):** If a fact can be found in the codebase, git history, existing mock/config pipelines, sibling screens, or build scripts—or if an internal implementation/test-seam choice is reversible and guided by repository precedent—look it up and decide yourself rather than pausing to ask the user (state what you chose and why in your report).
   - **External, one-way, or product/UI decisions (`Stop & Ask`):** Product direction comes from the human. Pause with `0` edits and ask the user whenever requirements, product/environment scope, target UI / Figma screen (e.g. an uncertain screen or multi-screen canvas), target merge branch, or external API/schema contracts are uncertain—never guess what to build or fabricate unverified contracts.
2. **Focused decision-tree questions with recommendations:**
   - When invoked **standalone** for interactive design grilling (e.g. *"clarify this plan"*, *"grill me"*), walk down each branch of the decision tree, resolving dependencies between decisions one-by-one, providing your `(Recommended)` answer and waiting for feedback on each question before continuing. Do not act on or edit code until the user confirms you have reached a shared understanding.
   - When gating an automated ticket run at Step 1, ask only the concrete blocking external decision(s) concisely with a `(Recommended)` option and wait for confirmation before editing code.
