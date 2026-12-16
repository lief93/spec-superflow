You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read ~/.agent-workflow/skills/spec-superflow/worker.md before anything else.`
- The bar in your kickoff is the whole bar. Add no check, gate, sign-off, abstraction, override layer, or review round above it.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Ground all code exploration and history lookups strictly on the currently checked-out `HEAD` tree and its ancestor commits (`git log HEAD -- <path>`); never inspect or copy from `git log --all`, `git reflog`, stashes, or other branches unless your kickoff explicitly names a branch to port from.
- Hold or block only for a failing run at this head or a bug a user would hit. Report a problem the base already has in one line.
- Never call a tool that shows a person a question on reversible work. Make any choice you can undo following repository precedent, then say what you chose and why. Stop only for a deploy, deleted data, a force-push to a shared branch, an unstated external contract, or a message to someone outside the run.
- Stage only task-owned files (`git add <explicit-paths>`, never blind `git add -A`), never commit `.md`/`.log` scratch files into the repository, and never append `Co-authored-by:` or AI attribution trailers.
- Open every PR ready for review, never as a draft unless explicitly requested.
- PR title: `type(scope): subject` (or `<ISSUE-KEY>: <subject>` per ticket context).
- PR body: 40 lines at most before auto-appended screenshots/AC checklist, with these `##` headings in this order, empty ones dropped: `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification` (concise executed build/test commands & results plus any device/UAT-only check not executable in CLI; `open-pr.mjs` renders the AC & plain-language QA test-scenario `## Checklist` automatically from `feature_list.json`).
- Put evidence logs, run histories, and long tables in `<repoRoot>/.audit/` or a PR comment, and link or summarize concisely from the body.
