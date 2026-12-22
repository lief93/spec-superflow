---
name: sf-interrogate
description: "Adversarial empirical stress-test of a change or design ('interrogate', 'adversarial review', 'challenge this', 'stress test this code', 'find blind spots', 'tear this apart'). Parallel adversaries try to break the change, and only findings proven by an executable run survive."
---

# Interrogate (`sf-interrogate`)

Adversaries try to break a change or a design. A finding survives only when a run proves it. Report the findings. Do not apply fixes during interrogation.

## Frame

The scope is what the user names. Otherwise it is the branch diff from its merge base with the base branch, through the working tree. State the intended behavior clearly from the ticket, commits, and diff. Ask the user via `sf-clarify` when the intent is genuinely unclear.

## Fan out

Spawn 2 parallel subagents in isolated temporary worktrees (copying or symlinking untracked local build environment files such as `local.properties` or cached package directories when needed by compiled builds) with the current diff applied. Give each adversary the scope, the intent, and this brief:

> Break this change. Prove each finding with an executable run against the real code through the project's native test/build runner (or direct binary/CLI execution), such as a failing test or runtime output showing the wrong behavior. For a design or plan, run a prototype or probe the current tree. Keep any temporary test files strictly inside your isolated temporary worktree (never pollute the main repository). Report each finding with a title, the exact command, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

## Verify

Verify each reported finding by rerunning its command against the real code (cleaning up temporary worktrees afterwards). Keep a finding only when the output shows the failure and the failure breaks the intent. Drop the rest. Merge findings that share a root cause. Adversaries find different failures, so the final verdict keeps the union of every verified finding, never just one adversary's list.

## Output

- **Intent**: the restatement of expected behavior.
- **Findings**: for each verified finding, the command, its output, how it breaks the intent, and which adversary/adversaries proved it. Say "no verified findings" when none survive.
- **Dropped**: for each adversary, the count of dropped hypotheses/findings and why.
