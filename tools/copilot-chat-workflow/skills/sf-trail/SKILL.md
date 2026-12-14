---
name: sf-trail
description: "Keep an append-only TSV decision trail for multi-step, long-running, or unattended work (ts, phase, decision, why, evidence, result) at .audit/<task-slug>.tsv (kept out of git via .git/info/exclude)."
---

# Show Me Your Work (`sf-trail`)

Keep one canonical append-only decision log for multi-step or long-running runs.

## Format

A single TSV file (`ts	phase	decision	why	evidence	result`), one single-line row per decision. Evidence is a concrete pointer (commit SHA, PR number, `file:line`, or external screenshot/artifact path), never prose:

```tsv
ts	phase	decision	why	evidence	result
2026-12-14T09:02:00Z	frame	traced billing and rawfile mock pipeline across 4 files	confirm existing mock switch before designing UI	commit 3a9f1c2	ready, 0 blockers
2026-12-14T09:20:00Z	scaffold	added BillState sealed model and wired rawfile fixture	get data shape right before screen layout	commit 7c21e0a	compile green
2026-12-14T09:45:00Z	verify	reverted ad-hoc helper and re-ran ViewModel + UI checks	checked real diff and test run instead of summary	commit 9b04d11	tests green
```

## Logging Rules

- **Plain words** (apply `sf-unslop`): log decision points and checkpoints—a fork chosen, a verifiable unit completed with its check output, a pivot/revert with its trigger, or a gate cleared. Skip trivial self-evident actions.
- **Append-only**: never edit or delete prior rows. Supersede a wrong call with a new row. When a fresh replacement/pickup run appends to an existing log, start with a `phase = start` row naming this run.
- **Local `.audit/` directory, left out of Git (`pstack` original)**: keep the log at `.audit/<task-slug>.tsv` inside the workspace, and ensure `.audit/` is listed in `$(git rev-parse --git-common-dir)/info/exclude` (never edit tracked `.gitignore`) so `git status` stays clean and `git add -A` never commits it unless the user explicitly asks to commit the trail.
