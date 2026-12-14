---
name: sf-how
description: "Explore the codebase to answer 'how does X work?', walk through runtime flow before changing something, and settle placement, ownership, or layering questions ('where should this live', 'which module owns this'). Use sf-why for historical motivation."
---

# How (`sf-how`)

Explore the codebase to answer "how does X work?" questions.

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

## 1. Explain

Spawn one read-only subagent (`explore` / `readonly: true`) that explores and explains in one pass. Give it the question and this brief:

> You are writing an architectural explanation for a senior engineer. Explore the codebase and write an explanation that a senior engineer unfamiliar with this area could read and walk away with a solid mental model. They should understand the architecture well enough to start working in it confidently. You have read-only access to the codebase.

## 2. Present

Present the subagent's output. Light edits for clarity or context from the conversation are fine. Do not substantially rewrite it.
