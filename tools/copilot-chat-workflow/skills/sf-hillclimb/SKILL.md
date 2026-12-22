---
name: sf-hillclimb
description: "Sustained, scientific optimization of one measurable metric against a target ('hillclimb', 'optimize startup/frame-time/bundle-size/eval-score iteratively'): freezes a vetted benchmark + regression gate, loops one hypothesis at a time (keep & commit only wins past noise, revert losses in full), and logs every attempt to .audit/<task>-hillclimb.tsv."
---

# Scientific Single-Metric Hillclimb (`sf-hillclimb`)

**You own the metric and the experiment's integrity. Supervise and measure; delegate individual attempts. One change, one measurement, keep or revert—never stack untested tweaks.**

## 1. Ground Workload & Fix the Stop Predicate

1. Trace the target path (`sf-how`) and select a realistic workload (data size, history, concurrency, cold/warm state) that reproduces the bottleneck. If no case reproduces the bottleneck, fix the repro before hillclimbing.
2. Fix **one primary metric**, its improvement direction, and a checkable **stop predicate** pairing a target with a minimum iteration floor (*e.g. ">=35% faster than baseline and at least 8 tested hypotheses"*).

## 2. Build, Vet & Freeze the Harness (`Build the Lever`)

1. Create a single repeatable command that runs the workload (median of `>=5` samples) and prints **`metric=<value> errors=<count> work_units=<count>`**.
2. Prove harness sensitivity on contrasting realistic workloads (confirming the target case reproduces the symptom while easier cases separate as expected); if the harness cannot distinguish wins from noise, revise the workload or metric. Vet the harness against `references/benchmark-checklist.md` (release/realistic config, `errors=0`, proof the work ran inside the timed region), then **freeze the harness**—never modify the ruler mid-climb.
3. Record baseline metric + a green run of the behavioral regression test gate before any code edit.
4. Open the decision log at `<repoRoot>/.audit/<task>-hillclimb.tsv` (`sf-trail`, excluded via `.git/info/exclude`) with columns:
   `id\thypothesis\tchange\tbefore\tafter\tdelta\ttests\tverdict\tnote`

## 3. Order Hypotheses by the 7 Performance Mantras (Cheapest Win First)

Ground every hypothesis in a concrete mechanism from Step 1 (*"hoist X out of per-item bind because it allocates on every scroll frame"*, never *"try caching something"*), ordered cheapest-first:
1. **Don't do it** (stop work whose output nothing consumes).
2. **Do it, but don't do it again** (deduplicate/memoize across identical inputs).
3. **Do it less** (batch, debounce, narrow invalidation scope).
4. **Do it later** (defer off the critical startup/frame path).
5. **Do it when they're not looking** (prefetch/idle-time).
6. **Do it concurrently** (parallelize independent I/O or CPU slices).
7. **Do it cheaper** (tighter data structure or algorithm).

## 4. The Loop (One Hypothesis per Iteration)

1. Delegate the single hypothesis to a **fresh subagent** with the frozen metric goal, file scope, and regression check. When several independent hypotheses are live, fan them out to parallel subagents in isolated git worktrees and benchmark each winner on the canonical harness.
2. Run the **frozen measurement harness** and the **regression test gate**.
3. **Keep or Revert:**
   - **Accept** only when the metric improves **past run-to-run noise** AND the regression gate stays green (and simplicity/correctness are preserved; keep a pure code simplification that holds the metric steady per `Laziness Protocol`). Commit immediately (`git add <explicit-files>`, one commit per accepted win).
   - **Revert in full** (`git checkout -- <files>`) if the delta is within noise, regresses, or breaks any test. Never keep a change because it *"might help"*.
4. Append the row (`kept` or `reverted`) to `.audit/<task>-hillclimb.tsv` and read the log before picking the next hypothesis. Push past the first plateau: on 3 consecutive rejections, pivot mantra category, combine near-misses, re-read underlying source/libraries, re-profile the new limiter, or try a more radical structural shape before concluding the hill is climbed.

## 5. Ship & Report

Stop when the predicate is met or remaining ideas are marginal. Never relax the correctness/regression predicate to meet the target, and surface being stuck instead of spinning. Run `sf-no-comments` + `sf-review` + `open-pr.mjs` (+ `sf-babysit` to green) with the accepted commits stacked in landing order. Report: **metric & target, baseline -> final (% delta, median & range), iterations (kept vs reverted), 1-line summary per accepted commit, `.audit/<task>-hillclimb.tsv` path, and top next hypothesis**.
