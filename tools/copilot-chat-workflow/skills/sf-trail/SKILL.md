---
name: sf-trail
description: "Keep an append-only TSV decision trail for multi-step, long-running, or unattended work (ts, phase, decision, why, evidence, result) at .audit/<task-slug>.tsv (kept out of git via .git/info/exclude)."
---

# Show Me Your Work (`sf-trail`)

Keep one canonical append-only decision log for multi-step, long-running, or unattended runs.

## Format

A single TSV file (`ts	phase	decision	why	evidence	result`), one single-line row per decision. Evidence is a concrete pointer (commit SHA, PR number, `file:line`, or external screenshot/artifact path), never prose:

```tsv
ts	phase	decision	why	evidence	result
2026-12-14T09:02:00Z	frame	traced billing and fixture loader across 4 files	confirm existing mock switch before designing UI	commit 3a9f1c2	ready, 0 blockers
2026-12-14T09:20:00Z	scaffold	defined BillingState model and wired fixture loader	get data shape right before screen layout	commit 7c21e0a	compile green
2026-12-14T09:45:00Z	verify	reverted ad-hoc helper and re-ran unit and UI checks	checked real diff and test run instead of summary	commit 9b04d11	tests green
```

## Logging Rules

- **Plain words** (apply `sf-unslop`): log decision points and checkpoints—a fork chosen, a verifiable unit completed with its check output, a pivot/revert with its trigger, or a gate cleared. For loop runs, log one row per iteration. Skip trivial self-evident actions.
- **TSV sanitization:** strip tabs and newlines inside every cell so columns never break, and prefix any cell starting with `=`, `+`, `-`, or `@` with a single quote (`'`) to prevent spreadsheet formula injection.
- **Exact `start` row protocol:** a run is one agent conversation. When a fresh run (pickup, replacement agent, or new chat) appends to an existing log—or appends again after another run's `start` row—inspect the log's existing tail rows first, then write a `phase = start` row whose `decision`/`why` records the `ts` range of prior rows not written by this run and whose `evidence` records this run's agent/session id. Use `phase = start` for nothing else.
- **Append-only:** never edit or delete prior rows. Supersede a wrong call with a new row.
- **Repeatable evidence:** prefer evidence produced by repeatable scripts/commands over hand-made one-offs.
- **Local `.audit/` directory, left out of Git:** keep the log at `.audit/<task-slug>.tsv` inside the workspace, and ensure `.audit/` is listed in `$(git rev-parse --git-common-dir)/info/exclude` (never edit tracked `.gitignore`) so `git status` stays clean and `git add -A` never commits it unless the user explicitly asks to commit the trail.

## Audit the log against the session

Before finishing a long or multi-step run, verify that every row in this run's stretches (from this run's `start` row—or row 1 if this run created the log—up to the next run's `start` row) tells the truth:

- Verify every row corresponds to an actual decision or action executed in this session.
- Verify every `evidence` pointer resolves and actually supports what the row claims.
- Append missing decision rows for any fork, pivot, or abandoned approach that shaped the work.
- For any wrong claim or non-resolving evidence, append a superseding correction row stating what actually happened and a valid pointer—never edit or delete earlier rows.

## Independent trail review & Attention section

For long or unattended runs, spawn an independent read-only subagent to audit `.audit/<task-slug>.tsv` against the session outcome (scanning for weak/absent evidence, skipped verification claims, risky hindsight choices, or subtle gaps). End the final reply with an **`Attention`** section listing each flag with its row reference (`No flags` is a valid value when clean).
