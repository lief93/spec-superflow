---
name: sf-debug
description: "Scientific diagnosis and root-cause verification loop for bugs and performance regressions ('diagnose', 'debug this', broken/throwing/failing/slow behavior). Refuses speculative fixes until a tight deterministic RED reproduction loop runs and goes GREEN."
---

# Diagnosing Bugs (`sf-debug`)

A discipline for bugs and regressions. Skip phases only when explicitly justified. Use `sf-how` and `sf-why` to understand affected code paths and commit history without creating scratch `.md` files inside the repository.

## Phase 1 — Build a feedback loop

**This is the skill.** Everything else is mechanical. If you have a **tight** pass/fail signal for the bug — one that goes red on _this_ bug — you will find the cause; bisection, hypothesis-testing, and instrumentation all just consume it. If you don't have one, no amount of staring at code will save you.

Spend disproportionate effort here. **Be aggressive. Be creative. Refuse to give up.**

### Ways to construct one — pick the fastest one matching the project's real runtime

1. **Failing test in the repository's native test runner** at whatever seam reaches the bug — unit, component/ViewModel, integration, or e2e (`gradlew test`, `hvigorw` local test, `xcodebuild test`, `pytest`, `go test`, `cargo test`, `vitest`/`jest`).
2. **UI snapshot / component harness** — headless component/snapshot test (e.g. Paparazzi, SnapshotTesting, Hypium/ArkUI preview or UI test runner, headless browser).
3. **Replay a captured payload / event sequence** through the real compiled/imported module in a focused test.
4. **CLI / HTTP invocation** against the real binary or running local service with a fixture input.
5. **Property / stress loop** inside the test runner (e.g. 1000 inputs or concurrent coroutine/async interleavings to trigger intermittent bugs).
6. **Bisection / differential run** (`git bisect run` executing the native test command, or comparing old vs new branch output on the same input).
7. **Structured HITL repro** (when real device hardware, OS permission UI, or unavailable external environment is strictly required — state why CLI reproduction cannot reach it).

### Tighten the loop

Once you have _a_ loop, **tighten** it: make it faster (narrow test scope), sharper (assert the exact user symptom, not "didn't crash"), and deterministic (pin time, seed RNG, isolate filesystem/network). For non-deterministic bugs, loop/stress the trigger to raise the reproduction rate until debuggable.

### When you genuinely cannot build a loop

Stop and say so explicitly via `sf-clarify`. List what you tried and ask for the missing environment, captured trace/log, or instrumentation permission. Do **not** proceed to edit production code without a loop.

### Completion criterion — a tight loop that goes red

Phase 1 is done when you can name **one command** — a test invocation or repro command — that you have **already run at least once** (paste the invocation and failing output), and that is:
- [ ] **Red-capable** — drives the actual bug code path and asserts the exact symptom, failing in RED now and turning GREEN once fixed.
- [ ] **Deterministic** & **Fast** & **Agent-runnable**.

No red-capable command, no Phase 2 or production edits.

## Phase 2 — Reproduce + minimise

Run the loop and watch it go red on the exact user-described symptom. Shrink the repro to the **smallest scenario where every remaining element is load-bearing**.

## Phase 3 — Hypothesise

Generate **3–5 ranked falsifiable hypotheses** before testing any of them:
> Format: "If `<X>` is the cause, then `<changing Y>` will make the bug disappear / `<changing Z>` will make it worse."

## Phase 4 — Instrument

Map each probe to a specific prediction, changing one variable at a time. Tag every temporary debug log with a unique `[DEBUG-xxxx]` prefix so cleanup is a single `grep` (`final-diff-audit.mjs` blocks leftover `[DEBUG-*]` probes). For perf regressions, measure baseline first, then bisect.

## Phase 5 — Fix + regression test

- **When a clear, practical test seam exists** (one that exercises the real bug pattern at a public/module seam using the repository's existing test framework without massive unrelated harness setup): write the focused failing regression test **before** the fix (`sf-sequence`: failing test first, then the smallest root-cause production fix), watch it fail in RED for the expected reason, apply the fix, and watch it turn GREEN.
- **When a failing unit test is impractical or no proper seam exists** (e.g. pure UI layout/styling defect, animation/device lifecycle, build/ProGuard config, or host-bridge integration where a unit test would only test mocks): **prefer no new test over a bad test**. Apply the smallest root-cause fix, verify directly on the closest executable surface (snapshot, build artifact, CLI/app run), and state explicitly why no unit-test seam applies.

## Phase 6 — Cleanup + post-mortem

- [ ] Verify on the same surface. The original repro now passes. "Inconclusive" or wrong-surface is not a pass. Flag it. Unit tests show branch behavior, not bug absence.
- [ ] Capture the original failing and passing outputs and run the regression test when applicable.
- [ ] All `[DEBUG-...]` probes and temporary scratch files removed (`0` repo clutter)
- [ ] Confirmed root cause stated clearly in the commit / PR message
