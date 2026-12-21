---
name: sf-how
description: "Explore the codebase to answer 'how does X work?', walk through runtime flow before changing something, and settle placement, ownership, or layering questions ('where should this live', 'which module owns this'). Use sf-why for historical motivation."
---

# How (`sf-how`)

Explore the current `HEAD` codebase to answer "how does X work?" questions and ground subsystem architecture before designing or editing code.

If the exploration scope is ambiguous on a read-only question, state your interpretation and explore (for code changes, clarify uncertain product/UI decisions with the user before editing).

## 1. Explain

Spawn one read-only subagent to explore and explain in one pass. In Copilot SDK use `task` with the available exploration role, not a Local-only `readonly` parameter. Collect any background result with `read_agent`. If already the assigned explorer, execute the brief directly without spawning again. Give it the question and this brief:

> You are writing an architectural explanation for a senior engineer. Explore the codebase and write an explanation that a senior engineer unfamiliar with this area could read and walk away with a solid mental model. They should understand the architecture well enough to start working in it confidently: entry-to-exit runtime call chain, where each piece of state and error handling is owned across layers, module/file boundaries, representative sibling implementations of the **same kind** (covering the most similar and most complete examples—never treating a different archetype such as a dialog/popup as precedent for a full screen), existing reusable containers/components/helpers with their real type and function signatures, and any downstream routes or contracts the flow touches (noting explicitly if a target route or screen does not exist yet in `HEAD`). Explore only the currently checked-out `HEAD` tree (use `git log HEAD -- <path>` only as a fallback when sibling conventions conflict or historical rationale is needed—never inspect `git log --all`, `git reflog`, or other branches). You have read-only access to the codebase.

## 2. Present

Present the subagent's output. Light edits for clarity or context from the conversation are fine. Do not substantially rewrite it.
