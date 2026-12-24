---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

If a *fact* can be found by exploring the environment (filesystem, tools, git history, or discovering sibling frames in a linked Figma file), look it up rather than asking me. The *decisions*, though, are mine — put each one to me and wait for my answer. Do not act on it until I confirm we have reached a shared understanding.

Product direction comes from the human. Execution should not block: run builds, tests, debugging, and technical designs where one shape clearly wins on `sf-design` principles yourself, and never hand the human a check you could run. Surface missing or conflicting specs (across ticket, QA cases, and Figma), unstated external contracts, irreversible external actions, options that alter user/caller-visible behavior or entry experience, genuine architectural trade-offs that design principles alone cannot settle, or a real dead end—providing your `(Recommended)` answer prioritizing user/maintainer experience (`Experience First`) and cleaner boundaries over implementation convenience.

- **Standalone interactive design grilling:** Interview me relentlessly about every aspect of this until we reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one-by-one. For each question, provide your `(Recommended)` answer. Ask the questions one at a time, waiting for feedback on each question before continuing. Asking multiple questions at once is bewildering.
- **During an automated workflow run (at any stage):** Pause and ask only the blocking question(s) concisely with a `(Recommended)` option, and wait for confirmation before acting on them.
