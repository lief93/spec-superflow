---
name: sf-blast-radius
description: "Find what a change could break somewhere else before it ships, beyond grep, and prove the core safety fact by running real code instead of just writing it up."
---

# Blast Radius (`sf-blast-radius`)

Find what a change breaks somewhere else, before it ships. Use for "blast radius of X", "what could this break", or verifying a diff before opening a PR.

Companion to `sf-how` and `sf-why`. `sf-how` tells you what the code does. `sf-why` tells you why it's shaped that way. `sf-blast-radius` tells you what it breaks somewhere else.

Listing the callers is not the job. The agent can grep those in a second. The job is the breakage grep won't show you.

## Don't trust your own writeup

A blast-radius writeup that sounds right is worthless. It reads as convincing whether or not it's true. So don't hand back the writeup. Find the one or two facts the whole thing depends on and prove them by running code.

### How sure are you

For each fact the change's safety depends on, get it as far down this list as is cheap, and say where it stopped.

1. You said so. Worthless on its own.
2. You pointed at the line. A real `file:line`, or the library's own source.
3. You showed the bad case can't happen. You walked the failure step by step and it doesn't reach.
4. You ran it. Executing the repository's native test runner (or an executable check that imports/links the real shipped module) and fails loud if you're wrong.
5. You reproduced it in the running app.

Step 4 is usually running the downstream consumer's native test target (or adding/running a focused contract test inside the repository's test runner) that exercises the real compiled/shipped code on the exact path you're worried about.

## Steps

1. Read the change. The diff, the symbols it adds, changes, and deletes, and what it now does differently, including the part the diff doesn't spell out. Pull the PR and its commits (when auditing a PR).
2. Find the one fact it's safe because of. Most changes that look risky are safe because of a single fact, like "this call only drops already-dead cache entries and does nothing else". Find that fact. If it holds, most risky cases are cleared at once. Spend your time here, not on a long list of maybes.
3. Look where grep stops. Read the source of the library you call, and check its pinned version and any local patch. Work out when things run: lifecycle ordering, coroutine/async cancellation, teardown, serialization defaults. Follow what a symbol search misses: the JSON/asset fixture an adapter reads, a DB column, a wire format, another language or layer reading the same bytes, a feature flag, code three hops downstream.
4. Be honest about each risk. Give it a real chance of happening and a real cost if it does. Keep the risks you confirmed. List the ones you checked and cleared separately. Cite a real `file:line`, a search that finds nothing is still an answer, and never make up a caller or an API.
5. Prove the one fact. Run a real test through the repository's native test runner (or a direct runtime invocation when the project itself is an interpreted script/CLI) against the real code, and paste what happened.
6. For a large or wide-reaching change, run two independent subagents and merge their verified findings.

## What to hand back

- **What it does.** What changed, including the part that isn't obvious.
- **The one fact it's safe because of.** State it, say which step you got it to, and show the proof. If you couldn't prove it, write unproven.
- **Risks.** Each names how it breaks, the `file:line`, how likely and how bad, and how to check. Paste the proof for the ones that matter.
- **Cleared.** What you checked and why it's fine.
- **Before you merge.** The cheapest native test or repro that catches the real bug.

Write it through `sf-unslop`, cite real code, and strip anything private/sensitive before it goes anywhere shared.

**Reply:** the writeup above, with the core safety fact either proven or explicitly marked `unproven`.
