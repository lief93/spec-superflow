---
name: sf-correct
description: "Eliminate mistake classes that agents keep repeating in a repository ('correct', 'stop repeating this mistake', 'enforce this convention structurally'): mines recent commits, reverts, PR review comments, and sf-memory rules, and fixes each recurring mistake at the highest structural level (1. Architecture -> 2. Types / Lint whose error names the replacement -> 3. Behavioral Test -> 4. sf-memory prose last)."
---

# Eliminate Recurring Agent Mistakes Structurally (`sf-correct`)

**When humans keep correcting agents for the same mistake in a repository, change the structure so the next agent cannot make it.**

Assume every contributor is a fresh agent that sees only the two files it opened, copies the nearest example, and takes the shortest path that compiles. Design the repository and checks so a change that looks right locally is right for the whole repository.

## 1. Find Recurring Mistake Classes

Read recent fixup commits, reverts, PR review threads, `sf-memory` project entries (`node .audit/.runtime/scripts/memory-engine.mjs --mode=recall-session --repo <repoRoot>`), and comments explaining workarounds. Group mistakes into classes—a class qualifies once it has occurred **twice** (or when the user explicitly invokes `sf-correct` on a mistake).

## 2. Fix Each Class at the Highest Level That Works

Always try level 1 first and fall down to lower levels only when a higher level cannot express the constraint:

1. **Eliminate it with architecture:** Give each piece of state one owner and each task one supported entry point. Restrict visibility (`internal`, `private`, package-private, module exports) so the wrong import or raw helper fails to compile. Replace hand-synced lists with one source of truth. Delete superseded patterns or dead code that a future agent would copy as precedent.
2. **Enforce it with types or a lint/CI rule whose error message names the fix:** Make the bad state unrepresentable in types. If bad code still compiles (e.g. calling a raw framework helper instead of the repository's unified wrapper, or hardcoding raw literals instead of design-system tokens), add or extend a repository lint / static-analysis / CI check **whose failure message names the exact file, type, or function to use instead**. When legacy occurrences already exist, fail only on newly added lines/usages so legacy files aren't broken out of scope.
3. **Test the behavior:** Add or tighten an architectural/behavioral test that fails when the invariant breaks and keeps passing when unrelated internals change. Fix or delete any existing test that still passes when the behavior it checks breaks, or that fails when only internals change.
4. **Write `sf-memory` prose last—only for pure judgment calls:** Nothing fails at compile time when an agent skims prose. Use `node .audit/.runtime/scripts/memory-engine.mjs --mode=remember` strictly for conventions that levels 1–3 cannot enforce statically, and **prune an existing `sf-memory` prose rule once levels 1–3 make its mistake impossible**.

## 3. Fix and Prove

- Land structural fixes one small verifiable commit per mistake class (`sf-sequence`).
- **Prove each new check fails on a real past mistake** before committing it (re-introduce the historical bad line transiently, confirm the compiler/lint/test fails with the helpful replacement message, then restore).
- Run the exact same check command locally that CI runs.
- Any inline lint/check exception goes on the offending line with a stated reason, an expiry/review condition, and explicit human approval.

## 4. Keep the Rule Table & Escalate Repeats

Keep a clear mapping of each active project rule to what enforces it (architecture, type/lint, behavioral test, or `sf-memory`). When a human corrects a mistake, fix it and record the rule. If an `advise` rule was already recorded in `sf-memory` (or docs) and the mistake happened again, prose failed—promote it to levels 1–3 (Architecture, Types/Lint, or Behavioral Test) in the same change, and prune redundant prose once the mistake can no longer happen.

## 5. Reply Format

For each mistake class:
- **Evidence** (commits / PR comments / repeated corrections);
- **Enforcement level chosen** (1 Architecture / 2 Type or Lint / 3 Test / 4 `sf-memory` judgment rule) and why a higher level did not apply;
- **Proof** (the exact failing error output captured against a real past mistake).
