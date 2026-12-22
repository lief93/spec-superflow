---
name: sf-sequence
description: "Sequence multi-step work, commits, and stacked PRs into small verifiable units ('sequence verifiable units'). Each unit ends in a runnable check, verifies green before the next starts, and orders commits so the sequence proves itself to a reviewer."
---

# Sequence Work into Verifiable Units (`sf-sequence`)

Order work as small units that each end in a state you can check, and do not advance until the current one is green.

In a sweep, migration, or multi-step feature, each unit is a bracket: known-good state, one change, run the check, proceed. Run the per-unit check even when a tool does the edits.

Deliver in the order that proves the work: write the failing test first, then the fix. Keep them in one green commit when splitting would leave a failing revision. Core types and scaffold before the feature. The baseline before the treatment. Each commit lands on its own.

## Routine client probes

For every client behavior change, including small fixes, the implementer tries to break each affected flow as part of its normal verification. No extra agents needed. Skip device work only for non-runtime changes that do not alter production runtime code or configuration (documentation, comments, or test-only edits).

- Exercise the normal path and a relevant failure or boundary case through the real entry point, and execute all `ai-e2e` and applicable `qa` end-to-end scenarios in `feature_list.json` through the real entry point on the running app before marking them passed. For logic alone use the native runner with boundary inputs, repeated events or controlled concurrency. Keep a reproducible input or seed.
- For client runtime changes, use a test device or emulator and disposable data. Try a plausible disruption (rapid repeat taps, back and re-entry, background/resume, interrupted requests or denied permissions). Check the resulting state and recovery, including unintended duplicate effects. Inspect app-specific crash, exception and hang/ANR logs for the run window without clearing logs. Do not disrupt a user's device, use live transactions or change global settings.
- Record the target, actions, expected vs observed state and relevant log result. For an in-scope failure, reproduce, fix, add regression coverage where practical and replay both paths. Missing required evidence blocks the commit.
- If an upstream screen, auth/login gate, or local environment/config error prevents reaching and exercising the target flow in the running app, verification is `Inconclusive`—never a pass and never waived as an unrelated pre-existing failure. Check documented repo or `sf-memory` local debug/mock run settings first without modifying production source code to bypass errors, drive the control surface as far as it goes, and if the target flow remains unreachable, stop before `git commit` (`BLOCKED`) and ask the user with the specific blocking screen and reason.

## Before every commit

When implementation is delegated to a worker, the worker may checkpoint small, ordered local unit commits on the unpushed working branch as each unit's local compile/unit-test check passes (zero AI attribution trailers, zero `user.name`/`user.email` overrides, unless the user opted out of commits), while strictly forbidden from running `git push`, `feature-list.mjs --mode=pass`, `feature-list.mjs --mode=review`, `feature-list.mjs --mode=figma-review`, or `open-pr.mjs`; local worker commits are unverified candidate checkpoints, and the **Main Agent (Coordinator)** personally executes the integrated verification gates against `HEAD` before finalizing any remaining commit, marking `--mode=pass`, or advancing to PR.

1. **Choose the check from the change, not the result.** Use the repository's documented build and test commands. A module check alone is sufficient only for intermediate per-unit checks or non-runtime/test-only edits; before final commit on any client production code or configuration change, build the affected app variant. For a shared primitive, trace all consumers, adapt them as needed and verify each on its real path.
2. **Check what will ship.** Stage only task-owned changes by explicit path or hunk. Inspect `git diff --cached` for accidental edits, debug code and unnecessary changes. If unrelated uncommitted source edits remain in the workspace, verify the staged candidate without depending on those uncommitted source changes while preserving local developer environment/credential configs (such as `local.properties`). For committed checks use the specified commit, not the index. Preserve developer files; do not depend on uncommitted sources. Recheck after any patch change.
3. **Verify on the matching surface.** Run the required build and tests. For a bug, replay the original failure on the staged candidate. Record the target, commands and exit status or interaction steps, and the observed result. A passing module check cannot replace a failed app build. Rerun the failed check on the corrected candidate; never narrow the target, switch variants or drop tests to claim success. Missing credentials, inaccessible runners, unreachable target flows and inconclusive results are not passes.
4. **Commit only when green; Main Agent owns release gates.** Each local unit checkpoint commit must pass its own unit check (never committing broken code or AI attribution trailers). If any required integrated check remains failed, inconclusive or unavailable, report `BLOCKED` with the exact gap and hand off unresolved failures with the original command and target—no final acceptance, `git push`, `feature-list.mjs --mode=pass`, PR, or completion claim until resolved under the Main Agent's own execution.
