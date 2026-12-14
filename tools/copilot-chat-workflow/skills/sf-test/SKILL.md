---
name: sf-test
description: "Behavioral testing discipline at pre-agreed public seams. Prevents implementation-coupled or tautological fake tests and enforces copying the repository's real installed test runner and imports."
---

# Behavioral Testing & Seams (`sf-test`)

Tests verify observable behavior through public interfaces, not implementation details. Code internals can change; behavioral tests shouldn't.

## Repo-Truth Pre-Read (Never Hallucinate Uninstalled Test Libraries)

Before writing any test in an existing repository:
1. Read 1–2 recent existing test files in the target test directory (`git log --no-merges -n 5 --stat -- <test-dir>`) and inspect the module's dependency manifest (`build.gradle*`, `oh-package.json5`, `package.json`, `Podfile`, `Cargo.toml`, `pyproject.toml`, etc.).
2. Reuse **only** test runners, base test classes/rules, and assertion/mock imports already installed and compiling in this repository, targeting the architectural layers this repository actually tests.
3. Always compile and run the test command to confirm exit code `0`.

## What a good test is & the Two-Edit Litmus Test

A test is a claim about what callers can observe through the module's interface: return values, errors, readable state transitions, and effects on true external system boundaries. See [tests.md](tests.md) and [mocking.md](mocking.md).

Judge every test against two imagined edits:
- **Break the behavior** (a wrong output, a skipped or doubled external effect, an unguarded invalid input). If the test still passes, it proves nothing.
- **Change the internals** while keeping every observable result identical. If the test fails, it is pinned to implementation details.

Keep tests that catch the first edit and survive the second. Never weaken an assertion to match a broken implementation—derive expected values independently from the requirement, and fix the root cause in production code (staging the failing test commit before the fix commit per `sf-sequence` for bug fixes).

## Seams — where tests go

A **seam** is the public boundary where you observe behavior without reaching inside or polluting existing production constructors with internal helpers, clocks, or test-only flags. Test strictly at the pre-agreed seam.

## Anti-patterns (Automatic Review Failures)

- **Implementation-coupled** — mocks your own domain classes/internal collaborators, tests private methods, or asserts internal call counts/order.
- **Tautological / No-Op** — recomputes the expected value using the same formula as production code, mocks the subject under test itself, or only exercises language built-ins (`String.trim()`, `data class copy()`) without invoking the real production class/ViewModel/function.
