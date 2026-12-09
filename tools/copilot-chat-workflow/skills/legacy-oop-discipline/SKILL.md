---
name: legacy-oop-discipline
description: "Object-oriented deep-module design, Sprout Class pattern for >400-line legacy files, domain state/strategy modeling, and zero-constructor-pollution testing seams."
---

# Legacy-Safe Object-Oriented Design Discipline

Apply these concrete structural transformations whenever designing or editing production code in an enterprise repository.

## 1. Deep Modules Over Procedural Managers (Ousterhout + Fowler)

A **deep module** hides substantial domain rules behind a narrow, obvious interface (`1–2` entry methods, `<= 4` typed parameters).

- **Kill `Feature Envy`:** Never write a procedural `OrderHelper.calculate(order)` that pulls `order.items`, `order.tier`, `order.region` out of an object to compute a result. Put the behavior on a cohesive domain object (`TransferQuotaPolicy`, `Money`, `TierDiscountRule`) that owns the invariant.
- **Kill Boolean Soup (`>= 2` synced booleans):**
  - Bad: `var isLoading: Boolean`, `var isError: Boolean`, `var canRetry: Boolean`
  - Good: `sealed interface SubmissionState { data object Idle ...; data object Submitting ...; data class Failed(val retryable: Boolean) ... }`
- **Kill Growing `if-else / switch` Ladders:**
  - When a feature adds another channel/type branch to an `if/when/switch` ladder, model each variant as a cohesive **Strategy / Rule object** or an exhaustive **Typed Dispatch Registry**.
- **No Speculative Wrappers (`1-Adapter` Ban):**
  - Never create `interface IFeeCalculator` + `class FeeCalculatorImpl` when production only ever has one implementation. One implementation = concrete deep class (or internal pure function), never a fake interface created just for unit-test mocking.

## 2. Sprout Class Pattern for Legacy God Files (`> 400` Lines)

When a target legacy class (`LegacyPaymentViewModel`, `LegacyOrderService`) already exceeds `400` lines:

1. **Do NOT rewrite or "clean up" the legacy class** (zero unrequested deletions of legacy null checks or `try/catch`).
2. **Do NOT append `50+` lines of new branching logic into the legacy class** (enforced by the `+30` net-line AST ratchet).
3. **Create a Sprout Class:**
   - Build a brand-new, package-private / `internal` cohesive domain class in the same package (e.g., `CrossBorderLimitEvaluator`) that encapsulates 100% of the new requirement's domain state and rules behind 1–2 clean methods.
   - Unit-test `CrossBorderLimitEvaluator` thoroughly through its own clean interface (`0` mocks needed!).
   - Add **only 2–3 lines** in the legacy class delegating to `CrossBorderLimitEvaluator`.

## 3. Testing Framework-Coupled Classes Without Polluting Constructors

Never add internal helpers, clocks, dispatchers, mappers, or flags to a production class constructor just to make unit tests easier.

- **Preferred Path A (Existing Module Seam):** Drive the class through the exact same public seam and DI test harness shown in the module's `[Golden Reference Test]` (`< 6` months old).
- **Preferred Path B (Sprout Class Seam):** Test the newly sprouted cohesive domain collaborator directly.
- **Escape Hatch Path C (Package-Local Pure Function):** If a small change sits inside a framework-locked class (`Activity`, `Fragment`, `UIViewController`) that cannot be instantiated cleanly:
  - Keep every constructor and `public` signature byte-for-byte unchanged;
  - Extract the pure decision/calculation into a stateless `internal` (Kotlin) / package-private `static` (Java) / module-internal (Swift) / non-exported (TS) pure function (`values in -> value out`), call it from the shell, and unit-test that pure function directly with concrete literals.
