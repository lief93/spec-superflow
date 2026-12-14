---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

Interview the user about every unresolved decision until you reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions step by step. For each question, provide your recommended answer (`(Recommended)`).

Ask one focused question (or a tightly coupled small set when gating a ticket at Stage 1) and wait for feedback before acting. Dumping unrelated questions at once is bewildering.

If a *fact* can be found by exploring the environment (codebase, git history, config files, build scripts, tools), look it up yourself rather than asking the user. The *decisions*, though, belong to the user — put each genuine business or design decision to them clearly and wait for their answer.

Do not write or modify code until shared understanding is confirmed.
