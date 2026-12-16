---
name: sf-ketchup
description: "Catch the user up on everything that changed since their last message in plain human language and visuals ('ketchup', 'catch me up', 'what happened while I was away'), listing every decision waiting on them so they can decide from the reply alone."
---

# Plain-Language Catch-Up & Decision Brief (`sf-ketchup`)

**Catch the user up on what changed since the last message they wrote, in plain human words and small visuals, and lay out every call waiting on them so they can decide from your reply alone.**

Assume the user remembers their last message and nothing after it (subagent reports and background notifications are not their messages).

## 1. Read-Only Gathering & Plain Human Voice

- **Keep this turn strictly read-only:** inspect git branches/diffs, `.audit/` state & trails, screenshots, and live PR/CI status (`watch-pr.mjs --status-only`), and verify every number against its source. Never edit code or trigger builds during `sf-ketchup`.
- **Plain human voice (`0` jargon):** Say what changed for users and the team, not internal mechanics (*"all tests and Jenkins checks pass"* rather than *"rollup OID statusCheckRollup=SUCCESS"*). Omit commit SHAs, raw commands, build numbers, and internal paths unless the user needs one to act.

## 2. Reply Structure (Spend Words on Decisions, Not Backstory)

1. **Opening 1-liner:** State immediately what waits on the user—or say nothing is waiting on them.
2. **What happened (visuals first, `<100` words of prose):**
   - Embed or link real captured UI screenshots (`Before | After` or `Figma | Rendered`) or a compact Mermaid diagram (`<= 6` nodes, `<= 8` plain words per node—never draw a box diagram of a flat todo list) when a visual explains the change faster than prose. Never invent numbers or mock screenshots.
   - Give **one short plain bullet per requested item**: what came of it, whether it is **done (PR green)**, **still running in CI**, **blocked**, or **not yet checked**, plus any bug found and fixed along the way. Never mark an item done if it still waits on the user.
3. **Action items waiting on the user (decidable from the reply alone):**
   - Only include calls **exclusively owned by the human** (merging/approving a green PR, choosing between product/UX/schema options, granting missing credentials, or authorizing an irreversible action). Work you can still finish yourself is **not** an action item—name remaining agent-owned work in one line instead.
   - For each human call, state in ~30 words: **the call (`Merge` / `Approve` / `Pick A or B`), your recommended pick, what it changes for users, the evidence behind your pick, its risk (even when low), and the clickable PR/ticket link**. For an A/B choice, state each option's gain and cost side by side.
