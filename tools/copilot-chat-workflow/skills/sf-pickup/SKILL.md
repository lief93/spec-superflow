---
name: sf-pickup
description: "Pause an in-progress run safely ('pause safely', 'handoff') or resume a paused/multi-session task ('pick up where we left off', 'resume task') from .audit/<task>.tsv and git history without redoing completed work."
---

# Safe Pause & Cold-Start Session Pickup (`sf-pickup`)

## Branch A — Pause Safely / Handoff (Stopping Mid-Task)

**You own a clean stop. Leave a checkpoint a cold-start session can resume without guessing.** Pause is explicit only—on "keep going", "going to bed, keep going", or "don't stop", do NOT pause.

1. **Stop at an atomic boundary.** Finish the current small step or back out half-written edits so the tree is coherent. Start nothing new and cancel any running background subagents.
2. **Take no irreversible external action.** Do not open a half-baked PR or push unverified commits unless a PR was already open.
3. **Make progress durable without red commits:**
   - Commit only verified units per `sf-sequence`. Keep uncommitted or failing edits in place without creating a red `wip:` commit, **AND save a durable patch backup to `.audit/<task-slug>-wip.patch`** (`git diff HEAD > .audit/<task-slug>-wip.patch`, plus a list of untracked task files on the resume card) so partial work cannot be lost across branch switches or cleanups. Record the exact pending checks, targets, and failures.
   - Ensure `.audit/<task-slug>.tsv` (`sf-trail`, excluded via `.git/info/exclude`) has an up-to-date row for the last completed unit, and write a compact resume card to `.audit/<task-slug>-resume.md` containing: **Goal**, **Completed & Verified Units (commit SHAs)**, **Pending Units & Backup Patch (`.audit/<task-slug>-wip.patch` if present)**, **Key Files & Decisions**, **Gotchas**, **Suggested skills** to load on resume, and **Exact First Command on Resume** (redact any tokens/secrets). If the user passed pause arguments describing what the next session will focus on, tailor the resume card accordingly. Do not duplicate long content already persisted in other `.audit/` artifacts—link/cite paths instead.
4. **Reply:** where you are in the loop, current branch & HEAD commit, `.audit/<task-slug>-resume.md` path (and `.audit/<task-slug>-wip.patch` if written), what is verified vs pending (paths, no diff dumps), and the exact first action on resume. **This is a pause, not a final completion report.**

---

## Branch B — Session Pickup (Resuming in a Fresh Session)

**You own the resume point. Read the prior trail—do not re-derive or redo completed work.**

1. **Locate the prior record.** Read `.audit/<task-slug>-resume.md`, `.audit/<task-slug>.tsv`, `.audit/state.json` (plus `feature-list.mjs --mode=show --repo .` if active), and check whether `.audit/<task-slug>-wip.patch` exists. Load any **Suggested skills** named in the resume card.
2. **Reconstruct operational state from Git.** Check active branch, `git log --oneline <base>..HEAD`, and `git status`. **Treat verified `.audit/` trail entries and passed checks on matching commits as authoritative—do not waste tokens re-verifying completed green work from scratch unless the tree changed.** Carry any unresolved checks forward and rerun them on the same targets before committing.
3. **Diff done vs pending & pick the verdict.** Compare what landed against what remains in `feature_list.json` or the resume card, append a `start` row to `.audit/<task-slug>.tsv`, and route to the matching verdict:
   - **`continue`**: resume directly from the first unfinished verifiable unit (`sf-sequence`).
   - **`ship`**: work is complete and verified; proceed to final review and PR publication.
   - **`ratify`**: confirm or override a prior conclusion/recommendation on the real artifact.
   - **`postmortem`**: diagnose a failed prior run before making further edits.
4. **Final proof still stands.** Before opening the PR, verify the complete result on the real surface (running the repository's native build & test suite, plus `sf-blast-radius` if shared cross-module contracts changed, followed by `sf-review`)—never rely solely on an unverified prior self-report.
5. **Reply:** where the prior session stopped, what you inherited vs. newly executed (ideally zero completed work redone), the resume point / verdict, and the outcome.
