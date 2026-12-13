---
name: legacy-oop-discipline
description: "Language-agnostic object-oriented deep-module design, cohesive responsibility boundaries, domain state/strategy modeling, and zero-constructor-pollution testing seams."
---

# Legacy-Safe Object-Oriented Design Discipline

Apply these concrete structural principles whenever designing or editing production code in an enterprise repository, across any programming language.

## 1. Deep Modules Over Procedural Managers (Ousterhout + Fowler)

A **deep module** hides substantial domain rules behind a narrow, obvious interface.

- **Kill `Feature Envy`:** Never write a procedural `OrderHelper.calculate(order)` that pulls `order.items`, `order.tier`, `order.region` out of an object to compute a result. Put the behavior on a cohesive domain object (`TransferQuotaPolicy`, `Money`, `TierDiscountRule`) that owns the invariant.
- **Kill Boolean Soup (`>= 3` synced status booleans):**
  - Replace multiple synchronized status booleans (`isLoading`, `isError`, `canRetry`) that allow impossible combined states with an explicit **State Machine / Discriminated Union / Sealed Type**.
- **Kill Growing `if-else / switch` Ladders:**
  - When a feature adds another channel/type branch to a growing dispatch ladder, model variants as cohesive **Strategy / Rule objects** or an exhaustive **Typed Dispatch Registry**.
- **No Speculative Wrappers (`1-Adapter` Ban):**
  - Unless the repository's own `[Golden Reference]` DI convention explicitly uses module-bound interfaces, do not create `IFoo` + `FooImpl` wrappers when production only ever has one implementation solely to mock internal logic in tests.

## 2. Cohesion vs. Sensible Sprout Class in Legacy Files

1. **Do NOT rewrite or "clean up" untouched legacy code** (zero unrequested deletions of legacy null checks, `try/catch`, or comments).
2. **Do NOT fragment cohesive code over arbitrary line counts:** If a change naturally belongs to an existing class's single responsibility (e.g., adding a normal action/state branch), keep it cohesive inside that class rather than scattering artificial `XxxHelper` files.
3. **Extract a Sprout Class when introducing a genuinely distinct domain responsibility:** When an already overloaded legacy class would otherwise absorb an independent new domain policy/engine (e.g., a new cross-border quota evaluator), encapsulate that new domain policy in a cohesive new domain class and delegate to it cleanly.

## 3. Testing Without Polluting Production Constructors

Never add internal helpers, clocks, dispatchers, mappers, or test flags to a production class constructor just to make unit tests easier.

- **Preferred Path A (Existing Module Seam):** Drive the class through the exact same public seam and DI/fake test harness shown in the module's `[Golden Reference Test]`.
- **Preferred Path B (Cohesive Domain Collaborator):** When a distinct domain policy was modeled as its own cohesive domain class in Stage 3a, unit-test its domain behavior directly (`0` mocks needed).
- **Escape Hatch Path C (Module-Internal Pure Function):** If a small calculation sits inside a framework-locked shell class that cannot be instantiated in unit tests, Stage 3a extracts the pure decision/calculation into a stateless module-internal pure function (`values in -> value out`) while keeping all constructors and public signatures untouched, so Stage 3b tests it with concrete inputs while all production files remain frozen.
