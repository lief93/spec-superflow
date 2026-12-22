---
name: sf-test
description: "Behavioral testing & TDD discipline through public interfaces and pre-agreed seams. Combines Matt Pocock's TDD skill (vertical tracer bullets, anti-horizontal-slicing, SDK-style boundary mocking, non-tautological assertions) with strict repository test-stack discovery."
---

# Behavioral Testing & Seam Discipline (`sf-test`)

## Philosophy

**Core principle:** Tests verify observable behavior through **public interfaces / pre-agreed seams**, not internal implementation details. Internal code can be refactored completely; behavioral tests shouldn't break unless user-observable behavior broke.

**Good tests** are integration-style across in-process logic: they exercise real code paths through public APIs and describe *what* the system does, not *how* it does it.

**Bad tests** are coupled to implementation: they mock internal collaborators, expose private fields/constructors (`@VisibleForTesting`), assert internal call counts instead of resulting state, or copy production formulas into expected values (tautological fake tests). If you rename an internal helper and tests fail while behavior is unchanged, those tests were testing implementation, not behavior.

See [tests.md](tests.md) for concrete patterns and [mocking.md](mocking.md) for system-boundary mocking & SDK-style per-operation interfaces.

## Mandatory Legacy Repository Test-Stack Rule

Before adding or changing tests:
1. Read **representative existing test files** of the same kind in the **same test directory / source set** of the affected module on `HEAD`, starting with the brief's references, and check the module's dependency manifests (use `git log HEAD -- <test-dir>` only as a fallback when same-kind siblings conflict on legacy vs. current style or historical motivation is needed). If no local match exists in that test directory/source set, use the closest comparable tests as guidance, not mandatory style. If none exist, rely on documented rules and installed dependencies.
2. **The repo overrides:** Copy the **exact installed test runner, assertion library, coroutine/async test harness, and that test suite's established layer seam** (what sibling tests in that directory instantiate for real vs. fake/mock across UI vs. unit/integration suites). **Never** import an uninstalled test framework, add unapproved test dependencies, or override an established suite seam with generic outside testing preferences.
3. Follow established naming, setup, resource/string lookup, and assertion conventions. Reuse applicable test bases, fixtures, and helpers instead of recreating them or hardcoding localized literals where siblings resolve resources dynamically.

## Anti-Pattern: Horizontal Blind Bulk-Test Slicing

**DO NOT write a pile of speculative shape-only tests detached from real behavior.** Horizontal bulk-testing tests *imagined* data shapes rather than *actual* behavior, producing insensitive tautological tests that pass when behavior breaks and fail on harmless refactors.

**Correct approach — Vertical behavioral slices:**
- **For Bug fixes (`sf-debug` + `sf-sequence`):** When the bug has a clear, practical local test seam, write ONE focused RED reproduction test for the exact symptom → verify it fails for the expected reason → write the minimal fix to go GREEN → replay the original symptom and commit the passing test and fix together. After checking whether the affected module already has an applicable unit, UI, or snapshot test suite, only when genuinely no practical test seam exists should you **prefer no new test over a bad mock-only test**, verify on the real surface instead, and note the missing seam explicitly.
- **For Features (`sf-sequence`):** Exercise real behavioral scenarios one by one through the module's public / existing seam (`0` pausing to ask the human to confirm internal seams when codebase architecture already defines them), asserting real state transitions, boundary inputs, and error handling.

## Workflow

### 1. Align Interface & Seam First
- Respect the pre-agreed public seam from `sf-design` (`0` test-induced constructor pollution on existing production classes).
- Prioritize critical behaviors, state transitions, and boundary/error conditions over trivial getter/data-class boilerplate.

### 2. Incremental Behavioral Verification
For each behavior and branch:
- Exercise the **real subject under test** through that suite's public / established seam (never mock the subject itself, and never re-implement business formulas inside the test file).
- When no established sibling test seam dictates otherwise, mock/substitute **only** true external system boundaries per [mocking.md](mocking.md), with one dedicated shape per external operation, and derive expected values from concrete independent literals in the requirement (using the suite's established resource/helper lookup where applicable). What an external service receives is behavior; a call to an internal helper is not. Assert the error type/code that callers branch on, not brittle error message prose.
- **Cover distinct branches in pairs:** Pair `"this never happens"` (guard/error/invalid/disabled/boundary branch) with `"a case where it does happen"` (valid/active branch) rather than testing only a single happy-path branch.
- **Judge each test against two imagined edits:**
  1. **Break the behavior** (return a wrong value, skip or double an effect, flip a branch condition): if the test still passes, it proves nothing—rewrite or delete it.
  2. **Change the internals** while keeping every observable result identical: if the test fails, it is coupled to implementation—re-anchor it to the public seam.
- Run the repository's real test command and confirm GREEN before advancing.

### 3. Prove test sensitivity

For each critical behavior covered by new or changed tests (including regression fixes), demonstrate a real failure and recovery. A focused pre-fix RED against missing or broken production behavior for the same symptom followed by GREEN already counts; whenever a test was **not** already proven RED before going GREEN, run the surgical mutation check below:

1. Run the focused test on the green candidate. Serially inside the current workspace (with no concurrent writers and without copying the whole repository), make **one surgical single-line mutation** in a production file already created or modified by this task (e.g. omit an effect or invert a guard). Never touch unrelated developer files, never change the test to force failure, and never stage (`git add`) the mutation.
2. Rerun the same focused test. Require the intended assertion to fail, not a build error, timeout, or unrelated failure. If it stays green, strengthen the test and repeat. Restore the exact original line via surgical edit (never a blunt `git checkout --` that could discard unrelated local edits), confirm `git diff` matches the pre-mutation candidate with zero residual mutation diff, and rerun the same test to GREEN.
3. Report the command, the fault, the failing assertion, and the restored GREEN result. If the proof is unavailable, report the gap instead of marking the check passed.

## Guardrails

- Do not change tests merely to match a wrong implementation.
- Do not weaken existing assertions unless expected behavior genuinely changed and the reason is clear.
- For flaky bugs, keep tightening determinism before claiming fixed and document the signal being locked down.

## Checklist Per Test
- [ ] Imports ONLY test packages already installed in the repository's manifests & existing tests
- [ ] Instantiates and exercises the real subject under test through its public / pre-agreed seam
- [ ] Asserts observable behavior / output state, never internal call choreography or tautological copy-pasted formulas
- [ ] Zero `@VisibleForTesting`, `__testOnly`, or extra constructor parameters added to existing production classes solely for tests
- [ ] Survives internal refactoring when external behavior is unchanged
