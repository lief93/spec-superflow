---
name: sf-no-comments
description: "Strip narration comments, workaround alibis, dead commented-out code, and correctness-hiding @Suppress / lint-disable annotations before review ('no comments', 'strip comments', 'clean up comments and suppressions'), fixing underlying our-code surprises instead of hiding them behind prose."
---

# Strip Comments & Workaround Alibis (`sf-no-comments`)

**Spawn Comment Sicko on the diff, act on accepted findings, and encode real constraints into types or tests rather than prose.**

## Scope

Use the caller's scoped files or diff against `origin/<baseBranch>` (default `main`), including any uncommitted task changes.

## Steps

1. **Spawn a read-only Comment Sicko subagent:**
   - Open its kickoff with: `Read .audit/.runtime/skills/sf-no-comments/references/comment-sicko.md in full before anything else.`
   - Pass the diff/file scope against the base branch. Do not restate its rules inline.
2. **Audit its report critically (defer to Comment Sicko's fresh perspective):**
   - Reject scope escapes (untouched legacy comments outside the ticket's modified hunks—`Legacy Sanctity` protects pre-existing legacy comments outside your diff!), exception-protected public API docs/license headers, and flags that treat intentional spec behavior as guilty.
   - Keep every flag on **newly added narration comments**, **commented-out code**, **newly added correctness/type-safety `@Suppress` / `lint-disable` annotations**, and **reshape flags (`MUST KILL`) on surprises in our newly written code**.
   - Before deleting an existing in-hunk `IMPORTANT` or `do not remove` comment, trace its symbol or check `sf-why` (`git log -S`). A keep survives only with proof it documents an external platform/vendor/protocol constraint we cannot change.
   - If a kill is ambiguous, delete it; if a keep justification is refuted or still ambiguous, delete it. If Comment Sicko's report violates scope or rules, reject and rerun once with the failure named; on a second invalid report, report it open.
3. **Reshape our-code surprises instead of leaving alibis:**
   - Fix trivial accepted `MUST KILL` flags directly by deleting a dead branch, dropping a redundant parameter, fixing the suppressed warning properly, or naming the symbol clearly so no comment is needed.
   - If an accepted `MUST KILL` requires reshaping types or boundaries across functions, separate design from edit: sketch the clean shape via **`sf-design`** first (stopping at the sketch), then implement the smallest in-scope root-cause fix (never widen the fence outside the ticket's scope, and never bolt on symptom guards). If the root cause is outside the ticket's scope, land only the smallest safe in-scope cleanup and report the out-of-scope root cause open.
4. **Encode real constraints:**
   - When a comment claims an internal invariant (`do not reorder`, `must match X`), replace the comment with the cheapest in-scope type constraint, exhaustive `when`/`switch`, runtime assertion, or behavioral test that enforces it automatically.
5. **Report:** deletion count, kept external-gotcha comments, removed `@Suppress`/lint suppressions, reshaped `MUST KILL` symbols, encoded constraints, unenforced constraints, and open out-of-scope items.
