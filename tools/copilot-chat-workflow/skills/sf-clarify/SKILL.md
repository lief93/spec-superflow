---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

If a *fact* can be found by exploring the environment (filesystem, tools, git history, or `probe_summary.json` / `file_frame_catalog`), look it up rather than asking me. The *decisions*, though, are mine — put each one to me and wait for my answer. Do not act on it until I confirm we have reached a shared understanding.

Product direction comes from the human. Execution should not block on checks, builds, tests, or technical designs where one shape clearly wins on `sf-design` principles (never hand the human a check you could run). **Experience First:** When implementation convenience conflicts with user delight, choose delight. The user is whoever consumes the work. For a UI that is the end user. For a library or an internal API it is the colleague who imports it. The engineer who maintains the code next is a user too.

1. **Surface each contradiction individually:** If you find a contradiction, surface it (*"X says A, but Y says B — which is right?"* with a `(Recommended)` pick). Never collapse multiple independent contradictions into one umbrella *"which source wins overall?"* question.
2. **Missing baseline is a blocking prerequisite:** The baseline is the spec. You do not touch it. No baseline, no parity claim. A blocking prerequisite, not a follow-up. If the baseline looks wrong, stop and ask, don't edit it. When a required state, element, or field is missing, empty, or hidden in the spec/baseline (after checking environment facts such as `file_frame_catalog`), surface each missing item as a blocking decision—never improvise missing specs from existing code components before the user confirms.

- **Standalone interactive design grilling:** Interview me relentlessly about every aspect of this until we reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one-by-one. For each question, provide your `(Recommended)` answer. Ask the questions one at a time, waiting for feedback on each question before continuing. Asking multiple questions at once is bewildering.
- **During an automated workflow run (at any stage):** Pause and list every distinct blocking contradiction and missing-baseline decision explicitly with `(Recommended)` answers rather than bundling them into a vague summary question, and wait for confirmation before acting on them.
