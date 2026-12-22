---
name: sf-conflict
description: "Resolve in-progress Git merge or rebase conflicts by tracing both sides' commit/PR/ticket intent first (sf-why) rather than guessing syntactically."
---

# Resolving Merge & Rebase Conflicts (`sf-conflict`)

1. **Inspect the conflict state.** Check `git status`, active merge/rebase heads (`MERGE_HEAD` / `REBASE_HEAD`), and every conflicted file.
2. **Trace primary sources for both sides (`sf-why`).** Before editing a single conflict marker, read the commits (`git log -p -n 3 <ours> -- <file>` and `git log -p -n 3 <theirs> -- <file>`), commit messages, and originating ticket/PR context for each conflicting hunk so you understand *why* both changes were made.
3. **Resolve each hunk by intent.** Preserve **both** intents wherever compatible. When the two sides are genuinely mutually exclusive, choose the side aligned with the stated merge/ticket goal and note the tradeoff explicitly (or ask via `sf-clarify` if it alters business behavior). Do **not** invent new unrelated behavior, and do **not** run `--abort` unless the user asks to abort.
4. **Verify before continuing.** Stage only the resolved paths and verify the merge or rebase result per `sf-sequence`. Run the repository's real compile/typecheck, test suite, and formatter/linter on the merged code and fix any breakage caused by the interaction of the two changes.
5. **Complete the merge or rebase.** Only after the staged result passes, finish the commit / `git rebase --continue` cleanly. If rebasing, continue the rebase process until all commits are rebased.
