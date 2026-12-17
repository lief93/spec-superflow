---
name: sf-sequence
description: "Sequence multi-step work, commits, and stacked PRs into small verifiable units ('sequence verifiable units'). Each unit ends in a runnable check, verifies green before the next starts, and orders commits so the sequence proves itself to a reviewer."
---

# Sequence Work into Verifiable Units (`sf-sequence`)

Order work as small units that each end in a state you can check, and do not advance until the current one is green.

In a sweep, migration, or multi-step feature, each unit is a bracket: known-good state, one change, run the check, proceed. Run the per-unit check even when a tool does the edits.

Deliver in the order that proves the work: write the failing test first, then the fix. Keep them in one green commit when splitting would leave a failing revision. Core types and scaffold before the feature. The baseline before the treatment. Each commit lands on its own.

## Before every commit

1. **Choose the check from the change, not the result.** Use the repository's documented build and test commands. A module check is sufficient only for a self-contained change with no wider obligation. For client integration, build the affected app variant. For a shared primitive, trace all consumers, adapt them as needed and verify each on its real path.
2. **Check what will ship.** Stage only task-owned changes by explicit path or hunk. Inspect `git diff --cached` for accidental edits, debug code and unnecessary changes. If other local edits remain, verify the exact index tree in isolation (for example, export it to an empty temporary directory with `git checkout-index --all --prefix=<absolute-temp-dir>/`). For committed checks use the specified commit, not the index. Preserve developer files; do not depend on uncommitted sources. Recheck after any patch change.
3. **Verify on the matching surface.** Run the required build and tests. For a bug, replay the original failure on the staged candidate. Record the target, commands and exit status or interaction steps, and the observed result. A passing module check cannot replace a failed app build. Rerun the failed check on the corrected candidate; never narrow the target, switch variants or drop tests to claim success. Missing credentials, inaccessible runners and inconclusive results are not passes.
4. **Commit only when green.** If a required check remains failed or unavailable, report `BLOCKED` with the exact gap. Hand off unresolved failures with the original command and target. No commit, push, PR or completion claim until resolved.
