# Benchmark & Measurement Vetting Checklist

Use this checklist whenever you produce or rely on a measured number: a PR's before/after speedup, a regression claim, a `sf-hillclimb` harness, or a library/config comparison. Answer each question with evidence from a real run—never a guess about the code.

## Before You Measure

- Write down the exact claim you expect to test (*e.g. "list render p50 drops by >=30% on the 5,000-item dataset"*).
- Read the measurement command/script and note what it times, counts, and ignores.
- Check machine load (`uptime` / active background builds). If background load cannot be stopped, **alternate interleaved runs (`A, B, A, B, ...`)** so both sides face identical noise, and state so.

## The 7 Vetting Questions

1. **Why not double? (Name the limiter):** Profile in an unreported run (profilers distort wall time) and map the bottleneck to source (CPU, main-thread layout, GC/allocation, I/O wait, lock contention, or load-generator saturation). If an optimization didn't move the number, the limiter explains why.
2. **Was it tuned identically?** Run both sides the way production runs them (release/R8/O2 flags, warm vs cold caches matching reality, identical dataset and config). Comparing a tuned side against debug defaults measures configuration, not code.
3. **Did it break physical/Amdahl limits?** Check the arithmetic: removing a piece that takes 10% of total time can speed the run up by at most ~11%. Any larger win measured a cache hit, an early error exit, or skipped work.
4. **Did it error?** Count failures/exceptions and verify outputs are **correct**, not merely non-empty (fast rejections look like speedups; retries look like regressions). Make the harness print `errors=<count>`.
5. **Does it reproduce?** Run each side at least **5 times interleaved (`A, B, A, B, ...`)** and report **median and range**. A delta smaller than run-to-run range is noise (`no measurable difference`).
6. **Does it matter end-to-end?** Alongside any micro-benchmark, measure the user-facing path and report the micro target's share of the whole.
7. **Did the work actually happen inside the timed window?** Confirm lazy sequences/flows were consumed, async tasks awaited, views actually laid out, and results not dead-code-eliminated. Make the harness print `work_units=<count>`.

## Reporting Format

Lead with the verdict (`faster` | `slower` | `no measurable difference` | `inconclusive`) and report: `<metric> <before> -> <after> (median of N interleaved runs, range <min>..<max>, errors=0, bound by <limiter>)`.
