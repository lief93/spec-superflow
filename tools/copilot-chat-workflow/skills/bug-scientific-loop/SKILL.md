---
name: bug-scientific-loop
description: "Scientific bug diagnosis and root-cause verification loop. Refuses speculative guards until a deterministic RED reproduction command exists and proves RED -> GREEN."
---

# Scientific Bug Diagnosis & Root-Cause Loop

Never guess at a bug fix and never ship speculative "belt-and-suspenders" guards (`if (x != null) return`) that merely mask a symptom without runtime proof.

## Phase 1: Construct a Tight RED Feedback Loop First

**Stop reading code to form theories until you have ONE automated command that reproduces the exact symptom in RED.**

Try in order of speed and determinism:
1. Failing behavioral test at the highest clean existing seam;
2. CLI / curl / Node / Gradle test-runner invocation feeding captured payload/trace data;
3. Headless snapshot / UI harness invocation reproducing the broken state;
4. For intermittent flakes: loop or parallelize the trigger (`50–100x`) with controlled timing until reproduction rate is deterministic (`>= 50%`).

If the environment genuinely blocks reproduction (e.g., requires inaccessible hardware or live mainframe credentials), **stop and ask the developer for a captured log/payload** instead of guessing a code change.

## Phase 2: Minimize & Binary-Search Hypotheses

1. **Minimize the repro:** Strip non-essential inputs one at a time while keeping the command RED.
2. **List 3–5 falsifiable hypotheses:** Each must state: *"If `<X>` is the cause, observing/probing `<Y>` will show `<Z>`."* Check `git log -S` / `git log -p` (`/why`) for recent regressions on the path.
3. **Tagged probes only:** If temporary logs are needed to bisect state, prefix every probe with a unique token like `[DEBUG-7c9a]`. Before completion, `grep` and remove 100% of `[DEBUG-` lines (`final-diff-audit.mjs` hard-fails on any leftover probe).

## Phase 3: Root-Cause Fix & Red-Then-Green Proof

1. Fix the **first place the system's invariant broke**, not the downstream crash site (a null guard is valid ONLY when `null` is a legitimate domain state documented by the contract).
2. Respect constructor sanctity: do **not** pollute production constructors just to write a shallow unit test. If a clean seam exists, turn the minimal repro into a regression test (`watch it fail -> apply fix -> watch it pass`).
3. Re-run the original un-minimized Phase 1 command and paste both the pre-fix RED output and post-fix GREEN output in the verification report.
