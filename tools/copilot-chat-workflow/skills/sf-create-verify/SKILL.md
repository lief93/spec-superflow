---
name: sf-create-verify
description: "Generate and prove a project-specific live verification skill that launches, health-checks, drives, captures evidence from, and cleans up your real app (UI, CLI, mobile, or service)."
---

# Create a Project-Local Live Verification Skill (`sf-create-verify`)

Every serious project needs a scripted, repeatable way for an agent to drive the real application the way a user does and capture proof. This skill interviews the repository and generates a tailored verification skill for future runs. Write the generated skill for a cold-start agent mid-task that has never seen the app, not for a human who already knows the repo.

## 1. Interview the Repository First (Ask the User Only What Code Cannot Show)

Inspect build configs, `package.json` / `Makefile` / `Gradle` / `hvigor` tasks, existing E2E/UI harnesses, and READMEs to determine:
- **Surface:** What does a user touch (mobile app, web UI, CLI/TUI, HTTP/gRPC service, desktop app, SDK library)? If a repo has several, pick the primary one and note the rest.
- **Run:** Exact local start/build command (prefer the repo's own documented dev command), ports, required env vars, auth, and seed/mock fixtures.
- **Drive:** Existing programmatic harnesses first (Playwright, Cypress, Android UI Automator / Paparazzi, HarmonyOS Hypium / UiTest, curl/HTTP scripts, expect/PTY/tmux runners) before inventing new scripts.
- **Observe:** What concrete evidence can be captured (screenshots, terminal transcripts, HTTP response bodies, logs, exit codes, DB/file side effects).
- **Isolate:** Can parallel instances run side by side (separate ports, data dirs, profiles) without clobbering the developer's active session? If not, say so explicitly in the generated skill so agents refuse to double-drive a shared instance.

**Broken-base prerequisite check:** Verify that the base checkout builds and starts as-is before generating the skill (fix or report a broken base first—a skill written against a broken base teaches wrong steps). When an unrelated missing asset blocks startup (e.g. a sample config or static dir), the generated skill may create it clearly marked as temporary verification scaffolding and must remove it in cleanup.

## 2. Generate the Verification Skill (Zero Tracked Repo Pollution by Default)

Write `.agents/skills/verify-<app>/SKILL.md` (and add `.agents/` to `$(git rev-parse --git-common-dir)/info/exclude` unless the user asks to commit it for the team). Include mandatory YAML frontmatter (`name: verify-<app>` and a `description` naming the app, surface, and when to reach for it—without frontmatter, harnesses will not register the skill) and concrete, zero-placeholder sections:

- **Launch:** Exact command to start the app for verification from a clean disposable data dir (including migrations and seed data), plus how to verify readiness and tear down. Ready means usable, not just an open port (e.g. a DB health check can pass while init scripts still run). For short-lived CLIs/TUIs, launch means building/installing once and driving each run in its own isolated PTY or tmux session.
- **Doctor:** One read-only check answering "is this instance worth driving?"—process up, right version/build, port owned by us, auth valid.
- **Drive:** Real selectors, routes, or CLI/HTTP invocations from this repo. Prefer stable semantic handles (accessibility IDs, test tags, ARIA labels, data attributes, prompt strings, route paths, CLI flags) over screen coordinates or tab order.
- **Evidence:** Exact artifact path (e.g. `.audit/evidence/`) and proof standards: exercise real user paths (no internal setters or test-only backdoor endpoints); capture both the action and resulting state/side effects (files written, rows inserted, messages sent); use mocks only at true external boundaries. When using a `dry-run` or test mode, observe and verify what it actually skips (files, network, git refs) rather than trusting its name.
- **Cleanup:** Tear down instances and temporary scaffolding created by the run while preserving captured evidence files at the named path. **Never kill by process name (`pkill`/`killall`); record and kill only the PIDs/containers you started.**
- **Helpers:** Any helper script shipped with the skill must be executable and its exact invocation shown in the skill body.

## 3. Seed the Feature Map

Create `.agents/skills/verify-<app>/features/README.md` plus one file per top 3–5 user-facing journeys (from routes, commands, menus, or docs) covering `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`. **If seed data or environment lacks a precondition a journey needs, report a failure and record the gap in `Gotchas`—never weaken the journey to make it pass.**

## 4. Prove the Generated Skill Before Handing Over

Execute the generated skill end-to-end once right now: **Launch -> Doctor -> Drive 1 mapped journey -> Capture Evidence -> Cleanup**, and confirm the evidence file still exists after cleanup (a cleanup that deletes the proof fails this step). Fix what fails, and **run the generated cleanup after every failed iteration too** so broken attempts never strand processes or ports. A verification skill that was never executed is a draft, not a deliverable. If you proved it in a stand-in environment (e.g. a local container instead of a fresh VM or remote stack), list every setup step the stand-in covered that remains unverified on the real target.
