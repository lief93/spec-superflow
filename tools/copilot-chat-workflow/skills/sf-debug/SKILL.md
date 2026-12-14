---
name: sf-debug
description: "Scientific diagnosis and root-cause verification loop for bugs and performance regressions ('diagnose', 'debug this', broken/throwing/failing/slow behavior). Refuses speculative fixes until a tight deterministic RED reproduction loop runs and goes GREEN."
---

# Diagnosing Bugs (`sf-debug`)

A discipline for bugs and regressions. Skip phases only when explicitly justified. Use `sf-how` and `sf-why` to understand affected code paths and commit history without creating scratch `.md` files inside the repository.

## Phase 1 — Build a feedback loop

**This is the skill.** Everything else is mechanical. If you have a **tight** pass/fail signal for the bug — one that goes red on _this_ bug — you will find the cause; bisection, hypothesis-testing, and instrumentation all just consume it. If you don't have one, no amount of staring at code will save you.

Spend disproportionate effort here. **Be aggressive. Be creative. Refuse to give up.**

### Ways to construct one — try them in roughly this order

1. **Failing test** at whatever seam reaches the bug — unit, integration, e2e.
2. **Curl / HTTP script** against a running dev server.
3. **CLI invocation** with a fixture input, diffing stdout against a known-good snapshot.
4. **Headless browser / UI runner** — drives the UI, asserts on rendered state/logs.
5. **Replay a captured trace.** Replay a real payload or event sequence through the code path in isolation.
6. **Throwaway harness** (placed in `$TMPDIR` or `~/.agent-workflow/runs/`, never committed to the repo).
7. **Property / fuzz loop.** Run 1000 inputs to trigger "sometimes wrong" output.
8. **Bisection harness** (`git bisect run`).
9. **Differential loop.** Run the same input through old vs new state and diff outputs.
10. **Structured HITL repro** (last resort when hardware/human action is strictly required).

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

Turn the minimised repro into a failing test at the **correct seam** (one exercising the real bug pattern using the repository's existing test framework), watch it fail in RED, apply the smallest root-cause production fix preserving surrounding legacy contracts, watch it turn GREEN, and re-run the original scenario.

## Phase 6 — Cleanup + post-mortem

- [ ] Original repro no longer reproduces and regression test passes
- [ ] All `[DEBUG-...]` probes and temporary scratch files removed (`0` repo clutter)
- [ ] Confirmed root cause stated clearly in the commit / PR message
