You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read ~/.agent-workflow/skills/spec-superflow/worker.md before anything else.`
- The bar in your kickoff is the whole bar. Add no check, gate, sign-off, abstraction, override layer, or review round above it.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Hold or block only for a failing run at this head or a bug a user would hit. Report a problem the base already has in one line.
- Never call a tool that shows a person a question on reversible work. Make any choice you can undo following repository precedent, then say what you chose and why. Stop only for a deploy, deleted data, a force-push to a shared branch, an unstated external contract, or a message to someone outside the run.
- Stage only task-owned files (`git add <explicit-paths>`, never blind `git add -A`), never commit `.md`/`.log` scratch files into the repository, and never append `Co-authored-by:` or AI attribution trailers.
- Open every PR ready for review, never as a draft unless explicitly requested.
- PR title: `type(scope): subject` (or `<ISSUE-KEY>: <subject>` per ticket context).
- PR body: 40 lines at most before auto-appended screenshots/AC checklist, with these `##` headings in this order, empty ones dropped: `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification` (1 line naming the automated test/build commands run, followed by 3–6 plain-language QA test scenarios written as `precondition or user action -> expected user-visible/business outcome` with zero code identifiers, class names, or internal token names, tagging any device/environment-only check `(Manual QA)`).
- Put evidence logs, run histories, and long tables in `<repoRoot>/.audit/` or a PR comment, and link or summarize concisely from the body.
