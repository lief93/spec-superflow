---
name: sf-pickup
description: "Pause an in-progress run safely ('pause safely', 'handoff') or resume a paused/multi-session task ('pick up where we left off', 'resume task') from .audit/<task>.tsv and git history without redoing completed work."
---

# Safe Pause & Cold-Start Session Pickup (`sf-pickup`)

## Branch A — Pause Safely / Handoff (Stopping Mid-Task)

**You own a clean stop. Leave a checkpoint a cold-start session can resume without guessing.**

1. **Stop at an atomic boundary.** Finish the current small step or back out half-written edits so the tree is coherent. Cancel any running background subagents.
2. **Take no irreversible external action.** Do not open a half-baked PR or push unverified commits.
3. **Make progress durable:**
   - Commit only verified units per `sf-sequence`. Leave incomplete or failing edits in place and record the exact pending checks, targets and failures on the resume card; do not create a red WIP commit.
   - Ensure `.audit/<task-slug>.tsv` (`sf-trail`, excluded via `.git/info/exclude`) has an up-to-date row for the last completed unit, and write a `<30`-line resume card to `.audit/<task-slug>-resume.md` containing: **Goal**, **Completed & Verified Units (commit SHAs)**, **Pending Units**, **Key Files & Decisions**, **Gotchas**, and **Exact First Command on Resume** (redact any tokens/secrets).
4. **Reply:** current branch & HEAD commit, `.audit/<task-slug>-resume.md` path, what is verified vs pending, and the exact first step on resume.

---

## Branch B — Session Pickup (Resuming in a Fresh Session)

**You own the resume point. Read the prior trail—do not re-derive or redo completed work.**

1. **Locate the prior record.** Read `.audit/<task-slug>-resume.md`, `.audit/<task-slug>.tsv`, and `.audit/state.json` (plus `feature-list.mjs --mode=show --repo .` if active).
2. **Reconstruct operational state from Git.** Check active branch, `git log --oneline <base>..HEAD`, and `git status`. Treat verified commits in the trail as authoritative progress—resist the urge to rewrite or re-explore from scratch. Carry any unresolved checks forward and rerun them on the same targets before committing.
3. **Diff done vs pending.** List what already landed vs what remains in `feature_list.json` or the resume card, append a `start` row to `.audit/<task-slug>.tsv`, and resume directly from the first unfinished verifiable unit (`sf-sequence`).
4. **Final proof still stands.** Before opening the PR, verify the complete result on the real surface (running the repository's native build & test suite, plus `sf-blast-radius` if shared cross-module contracts changed, followed by `sf-review`)—never rely solely on a prior session's unverified self-report.
