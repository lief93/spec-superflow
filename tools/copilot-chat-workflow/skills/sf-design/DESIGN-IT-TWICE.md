# Design It Twice

Based on "Design It Twice" (Ousterhout) — your first idea is unlikely to be the best. Uses the vocabulary in [SKILL.md](SKILL.md) — **module**, **interface**, **seam**, **adapter**, **depth**.

## Process

### 1. Frame the problem space

State the constraints any new or modified interface must satisfy:
- Existing callers and legacy guards that must remain backward-compatible (`0` unrequested edits to unrelated callers);
- Existing repository infrastructure to reuse (DI, environment/mock pipelines, routing, error types);
- Which dependency category ([DEEPENING.md](DEEPENING.md)) applies.

### 2. Sketch at least 2 distinct shapes (or fan out 3+ sub-agents for large designs)

Contrast genuinely different shapes:
- **Shape A (Minimal interface):** Aim for 1–2 entry points max; maximize leverage and hide state rules internally.
- **Shape B (Caller/extension optimized):** Optimize for the repository's existing slice pattern and default caller ergonomics.

For each shape, note:
1. Types, method signatures, invariants, and error modes;
2. What the implementation hides behind the seam;
3. Exact pre-agreed test seam (zero test-induced constructor pollution).

### 3. Pick and recommend

Contrast by **depth** (leverage at the interface), **locality** (where change concentrates), and **seam placement**, and state a clear recommendation.
