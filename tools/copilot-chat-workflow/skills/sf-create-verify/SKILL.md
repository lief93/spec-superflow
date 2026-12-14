---
name: sf-create-verify
description: "Generate and prove a project-specific live verification skill that launches, health-checks, drives, captures evidence from, and cleans up your real app (UI, CLI, mobile, or service)."
---

# Create a Project-Local Live Verification Skill (`sf-create-verify`)

Every serious project needs a scripted, repeatable way for an agent to drive the real application the way a user does and capture proof. This skill interviews the repository and generates a tailored verification skill for future runs.

## 1. Interview the Repository First (Ask the User Only What Code Cannot Show)

Inspect build configs, `package.json` / `Makefile` / `Gradle` / `hvigor` tasks, existing E2E/UI harnesses, and READMEs to determine:
- **Surface:** What does a user touch (mobile app, web UI, CLI/TUI, HTTP/gRPC service, SDK library)?
- **Run:** Exact local start/build command, ports, required env vars, mock/seed data (`rawfile` / fixtures).
- **Drive:** Existing programmatic harnesses first (Playwright, Android UI Automator / Paparazzi, HarmonyOS Hypium / UiTest, curl/HTTP scripts, PTY/CLI runners) before inventing new scripts.
- **Observe & Isolate:** What concrete evidence can be captured (screenshots, HTTP responses, exit codes, DB/file side effects), and whether parallel instances can run without clobbering the developer's active session.

## 2. Generate the Verification Skill (Zero Tracked Repo Pollution by Default)

Write `.agents/skills/verify-<app>/SKILL.md` (and add `.agents/` to `$(git rev-parse --git-common-dir)/info/exclude` unless the user asks to commit it for the team) with concrete, zero-placeholder sections:
- **Launch:** Exact command to reach a genuinely usable ready state + teardown.
- **Doctor:** One read-only check confirming the right build/process/port is healthy before driving.
- **Drive:** Real selectors, routes, or CLI/HTTP invocations from this repo.
- **Evidence:** Exact artifact path (e.g. `.audit/evidence/`) capturing both the action and observable end state/side effects.
- **Cleanup:** Tear down only processes/containers started by this run while preserving captured evidence files.

Create `.agents/skills/verify-<app>/features/README.md` mapping the top 3–5 core user journeys (`How to reach it`, `Driving command`, `Observable pass state`, `Gotchas`).

## 3. Prove the Generated Skill Before Handing Over

Execute the generated skill end-to-end once right now: **Launch → Doctor → Drive 1 mapped journey → Capture Evidence → Cleanup**, and confirm the evidence file still exists after cleanup. A verification skill that was never executed is a draft, not a deliverable.
