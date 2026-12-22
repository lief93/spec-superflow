---
name: sf-debug
description: "Diagnose bugs and performance regressions ('diagnose', 'debug this', broken/throwing/failing/slow behavior). Reproduce the reported symptom, prove its cause and verify the fix on the same surface."
---

# Diagnosing Bugs (`sf-debug`)

A discipline for bugs and regressions. Skip phases only when explicitly justified. Use `sf-how` and `sf-why` to understand affected code paths and commit history without creating scratch `.md` files inside the repository.

## Phase 1 — Reproduce on the matching surface

Reproduce it yourself where the failure occurs. For an app interaction, run the app on a suitable device or emulator and perform the reported steps. For a pure calculation, call the actual function with the failing input. For a build failure, run the failing target.

If the trigger is elusive, tighten the conditions or instrument the real path. Ask the user only after trying the available controls and explaining what they cannot reach.

### Shorten the diagnostic loop without changing the acceptance target

1. **Failing test in the repository's native test runner** at whatever seam reaches the bug — unit, component, integration, or e2e (`gradlew test`, `hvigorw` local test, `xcodebuild test`, `pytest`, `go test`, `cargo test`, `vitest`/`jest`).
2. **UI snapshot / component harness** — isolate rendering or state changes. A component check does not establish what happened in the running app.
3. **Replay a captured payload / event sequence** through the real compiled/imported module in a focused test.
4. **CLI / HTTP invocation** against the real binary or running local service with a fixture input.
5. **Property / stress loop** inside the test runner (e.g. 1000 inputs or concurrent coroutine/async interleavings to trigger intermittent bugs).
6. **Bisection / differential run** (`git bisect run` executing the native test command, or comparing old vs new branch output on the same input).

### Tighten the loop

Once you have _a_ loop, **tighten** it: make it faster (narrow test scope), sharper (assert the exact user symptom, not "didn't crash"), and deterministic (pin time, seed RNG, isolate filesystem/network). For non-deterministic bugs, loop/stress the trigger to raise the reproduction rate until debuggable.

### When you genuinely cannot build a loop

Stop and say so explicitly via `sf-clarify`. List what you tried and ask for the missing environment, captured trace/log, or instrumentation permission. Do **not** proceed to hypothesise or edit production code without a loop.

### Evidence before editing

Record the target, the command or interaction sequence actually tried, and the observed failure. A repeatable UI sequence counts; do not replace it with a faster test that misses the symptom. If you catch yourself reading code to build a theory before a red-capable repro command or interaction exists, stop — jumping straight to a hypothesis is the exact failure this skill prevents. No red-capable repro, no Phase 2.

## Phase 2 — Reproduce + minimise

Run the loop and watch it go red on the exact user-described symptom. Shrink the repro to the **smallest scenario where every remaining element is load-bearing**.

## Phase 3 — Hypothesise

Generate **3–5 ranked falsifiable hypotheses** before testing any of them:
> Format: "If `<X>` is the cause, then `<changing Y>` will make the bug disappear / `<changing Z>` will make it worse."

## Phase 4 — Instrument

Map each probe to a specific prediction, changing one variable at a time. Tag every temporary debug log with a unique `[DEBUG-xxxx]` prefix so cleanup is a single `grep` (`final-diff-audit.mjs` blocks leftover `[DEBUG-*]` probes). For perf regressions, measure baseline first, then bisect.

## Phase 5 — Fix + regression test

- **Be scientific:** Every shipped line traces to runtime evidence. Belt-and-suspenders code that "might help" is a hypothesis, not a fix, and does not ship. When evidence refutes a hypothesis, revert what it motivated.
- **When a clear, practical test seam exists** (one that exercises the real bug pattern at a public/module seam using the repository's existing test framework without massive unrelated harness setup): write the focused failing regression test **before** the fix (`sf-sequence`: failing test first, then the smallest root-cause production fix), watch it fail in RED for the expected reason, apply the fix, and watch it turn GREEN.
- **When no practical test seam exists**, prefer no new test over a mock that cannot expose the defect. Apply the smallest justified fix and replay the original scenario.

## Phase 6 — Cleanup + post-mortem

- [ ] Verify on the same surface. The original repro now passes. "Inconclusive" or wrong-surface is not a pass. Flag it. Unit tests show branch behavior, not bug absence.
- [ ] Capture the original failing and passing outputs and run the regression test when applicable.
- [ ] All `[DEBUG-...]` probes and temporary scratch files removed (`0` repo clutter)
- [ ] Confirmed root cause stated clearly in the commit / PR message
