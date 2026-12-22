# Design It Twice

When exploring alternative interfaces for a module or cross-seam change, use this pattern. Based on "Design It Twice" (Ousterhout) — your first idea is unlikely to be the best.

Uses the vocabulary in [SKILL.md](SKILL.md) — **module**, **interface**, **seam**, **adapter**, **leverage**, **locality**.

## Process

### 1. Frame the problem space

State the problem space and constraints any new or modified interface must satisfy:

- The constraints any new interface would need to satisfy (including legacy caller backward compatibility)
- Existing repository infrastructure to plug into (DI, transport/mock pipelines, routing, error types)
- The dependencies it relies on, and which category they fall into (see [DEEPENING.md](DEEPENING.md))
- A rough illustrative sketch to ground the constraints — not a final proposal, just enough to make constraints concrete

### 2. Sketch radically different candidate shapes (or spawn 3+ parallel sub-agents for large designs)

Produce at least **2** (or **3–4** in parallel sub-agents for large designs) genuinely different interfaces, each under a distinct design constraint:

- **Design 1 (Minimize the interface):** Aim for 1–3 entry points max. Maximise leverage per entry point.
- **Design 2 (Maximise flexibility):** Support extension and evolving use cases cleanly.
- **Design 3 (Optimise for the most common caller):** Make the default caller path trivial.
- **Design 4 (if cross-network / cross-seam):** Design around **Ports & Adapters** for cross-seam dependencies ([DEEPENING.md](DEEPENING.md)), keeping transport DTOs strictly behind the adapter.

For each candidate design, state:

1. **Interface** (types, methods, params — plus invariants, ordering, error modes)
2. **Usage example** showing how callers use it
3. **What the implementation hides behind the seam**
4. **Dependency strategy, adapters, and pre-agreed test seam** (`0` test-induced constructor pollution)
5. **Trade-offs** — where leverage is high, where it's thin

### 3. Compare and recommend

Present designs sequentially so the reader can absorb each one, then contrast them by **depth** (leverage at the interface), **locality** (where change concentrates), and **seam placement**.

Be opinionated—give a decisive architectural recommendation (which design is strongest and why, or a hybrid combining the strongest elements) rather than a passive menu.
