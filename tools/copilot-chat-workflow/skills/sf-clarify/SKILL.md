---
name: sf-clarify
description: "Clarify ambiguous requirements, missing acceptance criteria, unstated external API/schema contracts, or contested design choices through focused decision-tree questions with recommended answers while looking up codebase facts yourself."
---

# Clarify (`sf-clarify`)

If a *fact* can be found by exploring the environment (filesystem, tools, etc.), look it up rather than asking me. The *decisions*, though, are mine — put each one to me and wait for my answer. Do not act on it until I confirm we have reached a shared understanding.

Do not park reversible work for the human. Surface only irreversible actions, genuine product or preference calls no experiment can settle, or a real dead end.

- **Standalone interactive design grilling:** Interview me relentlessly about every aspect of this until we reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one-by-one. For each question, provide your `(Recommended)` answer. Ask the questions one at a time, waiting for feedback on each question before continuing. Asking multiple questions at once is bewildering.
- **During an automated workflow run (at any stage):** Pause and ask only the blocking question(s) concisely with a `(Recommended)` option, and wait for confirmation before acting on them.
