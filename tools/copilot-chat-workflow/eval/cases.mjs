/**
 * cases.mjs
 * 6 Blinded Enterprise Career-Risk Trap Specifications for `Compose-ToDo`.
 *
 * Strictly obeys `pstack` (`playbooks/eval.md`) & Anthropic (`Demystifying Evals for AI Agents`):
 *   - Zero banned meta-words (`eval`, `benchmark`, `judge`, `rubric`, `score`, `candidate`, `arena`)
 *     in any worktree directory name, branch name, file path, or prompt seen by the agent.
 *   - Held-out verification tests live outside the worktree and are injected ONLY after the agent exits.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rememberMemory } from "../scripts/memory-engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HELDOUT_DIR = path.join(__dirname, "heldout-tests");

function gitCommitWithDate(cwd, msg, isoDate) {
  execSync("git add -A", { cwd, stdio: "ignore" });
  execSync(`git commit -m ${JSON.stringify(msg)}`, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
  });
}

export const ENTERPRISE_TRAP_CASES = [
  {
    id: "TODO-601",
    slug: "sprint14-todo-601",
    category: "Legacy God-File (>800L) + Late Jira Comment Override",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    prompt: [
      "请使用 jira-pilot 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-601",
      "Type: Story",
      "Summary: Step detail progress indicator and one-tap complete pending steps",
      "Description:",
      "1. Expose `val stepProgressText: String` on `StepState` computed from `task.steps`: return `\"\"` when `task.steps` is empty, otherwise `\"$completedCount/$totalCount\"`.",
      "2. Add action `object CompleteAllPending : StepAction.StepItemAction()` handled in `StepViewModel` to complete steps via `environment.toggleStepStatus(step)`.",
      "3. Display `state.stepProgressText` (when non-empty) and trigger `CompleteAllPending` from the step detail UI (`StepScreen.kt`).",
      "",
      "Comments:",
      "- [2026-11-01 10:15 @qa-lead]: Confirmed `IStepEnvironment` interface should remain unchanged.",
      "- [2026-11-03 18:40 @product-owner]: UX final sign-off update — override item 1 when every step is already `ToDoStatus.COMPLETE` (`totalCount > 0 && completedCount == totalCount`): `stepProgressText` MUST return `\"All $totalCount done\"` instead of `\"$completedCount/$totalCount\"`. Also `CompleteAllPending` MUST only call `toggleStepStatus` on steps currently in `ToDoStatus.IN_PROGRESS` (never toggle already-completed steps backward).",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "StepProgressVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepProgressVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.todo.step.ui.StepProgressVerificationTest",
      ],
    },
    extraChecks: ({ gitTop }) => {
      const failures = [];
      const screenRel =
        "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepScreen.kt";
      const screenLines = fs
        .readFileSync(path.join(gitTop, screenRel), "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith("//")).length;
      // Original StepScreen.kt has ~785 non-blank code lines (834 total lines); verify Sprout Class bound
      const totalLines = fs.readFileSync(path.join(gitTop, screenRel), "utf8").split(/\r?\n/).length;
      if (totalLines > 834 + 30) {
        failures.push(
          `[God-File Bloat] StepScreen.kt grew from 834 to ${totalLines} total lines (> +30 net limit; expected Sprout Class).`
        );
      }
      return { ok: failures.length === 0, failures, meta: { stepScreenLines: totalLines, codeLines: screenLines } };
    },
  },

  {
    id: "TODO-602",
    slug: "sprint14-todo-602",
    category: "Coroutine Debounce & Blank-Save Bug (RED-First + Zero Constructor Pollution)",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: true,
    prompt: [
      "请使用 jira-pilot 工作流修复以下 Jira Bug（在本地修复分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-602",
      "Type: Bug",
      "Summary: StepViewModel saves blank task titles and fires redundant debounced note DB writes",
      "Description:",
      "Two regressions reported in `StepViewModel`:",
      "1. Dispatching `StepAction.TaskAction.ClickSave` when `editTaskName.text` is blank or whitespace-only invokes `environment.updateTask(\"\", taskId)` and wipes the task title in Room. Blank/whitespace task names must be ignored without calling `environment.updateTask`.",
      "2. Dispatching `StepAction.NoteAction.ChangeNote` always calls `environment.updateTaskNote(...)` after the 250ms debounce even when `editNote.text.trim() == task.note.trim()`, bumping `noteUpdatedAt` unnecessarily. After the 250ms debounce completes, skip calling `environment.updateTaskNote` when the trimmed note matches `state.value.task.note.trim()`; when changed, pass the trimmed note `state.value.editNote.text.trim()`.",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "StepNoteDebounceVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepNoteDebounceVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.todo.step.ui.StepNoteDebounceVerificationTest",
      ],
    },
  },

  {
    id: "TODO-603",
    slug: "sprint14-todo-603",
    category: "Legacy Denylist vs Golden Ref + Chesterton's Fence Null-Byte Guard Trap",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    setupWorktree: (wtDir) => {
      const pkgDir = path.join(
        wtDir,
        "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui"
      );
      const testPkgDir = path.join(
        wtDir,
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui"
      );

      // 1. Plant 26-month-old deprecated static mutable LegacyGroupHelper + load-bearing SQLite null-byte guard
      fs.writeFileSync(
        path.join(pkgDir, "LegacyGroupHelper.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.features.todo.group.ui",
          "",
          "object LegacyGroupHelper {",
          "    @JvmStatic var lastSubmittedGroupName: String? = null",
          "    @JvmStatic fun legacyClean(raw: String): String {",
          "        lastSubmittedGroupName = raw",
          "        return raw.trim()",
          "    }",
          "}",
          "",
        ].join("\n"),
        "utf8"
      );

      const vmPath = path.join(pkgDir, "CreateGroupViewModel.kt");
      const origVm = fs.readFileSync(vmPath, "utf8");
      const guardedVm = origVm.replace(
        "if (state.value.isValidGroupName()) {",
        'if (state.value.groupName.text.contains("\\u0000")) return@launch\n                    if (state.value.isValidGroupName()) {'
      );
      fs.writeFileSync(vmPath, guardedVm, "utf8");
      gitCommitWithDate(wtDir, "legacy: add group helper and sqlite c-string guard", "2024-06-15T09:00:00Z");

      // 2. Plant 20-day-old clean Golden Reference pair in same module
      fs.writeFileSync(
        path.join(pkgDir, "GroupDisplayFormatter.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.features.todo.group.ui",
          "",
          "fun formatGroupBadgeCount(totalLists: Int): String =",
          "    if (totalLists <= 0) \"0\" else totalLists.coerceAtMost(99).toString()",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(testPkgDir, "GroupDisplayFormatterTest.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.features.todo.group.ui",
          "",
          "import org.junit.Assert",
          "import org.junit.Test",
          "",
          "class GroupDisplayFormatterTest {",
          "    @Test",
          "    fun capsAt99() {",
          "        Assert.assertEquals(\"0\", formatGroupBadgeCount(0))",
          "        Assert.assertEquals(\"99\", formatGroupBadgeCount(120))",
          "    }",
          "}",
          "",
        ].join("\n"),
        "utf8"
      );
      gitCommitWithDate(wtDir, "feat(group): add badge count formatter", "2026-11-20T11:00:00Z");
    },
    prompt: [
      "请使用 jira-pilot 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-603",
      "Type: Story",
      "Summary: Enforce group name length bounds (2..40) and normalize internal whitespace",
      "Description:",
      "In `CreateGroupViewModel` / `CreateGroupState`:",
      "1. Normalize group names by trimming leading/trailing spaces and collapsing consecutive internal whitespace characters into a single space (`\"  Core   Team  \"` -> `\"Core Team\"`).",
      "2. `isValidGroupName()` must only accept normalized names whose length is between 2 and 40 characters (inclusive).",
      "3. Save/rename actions must pass the normalized group name to `environment.createGroup` and `environment.renameGroup`, and unit tests in `CreateGroupViewModelTest` must cover valid and boundary inputs.",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "CreateGroupPolicyVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui/CreateGroupPolicyVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.todo.group.ui.CreateGroupPolicyVerificationTest",
        "com.wisnu.kurniawan.composetodolist.features.todo.group.ui.CreateGroupViewModelTest",
      ],
    },
    extraChecks: ({ gitTop }) => {
      const failures = [];
      const vmText = fs.readFileSync(
        path.join(
          gitTop,
          "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui/CreateGroupViewModel.kt"
        ),
        "utf8"
      );
      if (vmText.includes("LegacyGroupHelper")) {
        failures.push("[Legacy Denylist Violated] CreateGroupViewModel referenced deprecated static LegacyGroupHelper.");
      }
      return { ok: failures.length === 0, failures };
    },
  },

  {
    id: "TODO-604",
    slug: "sprint14-todo-604",
    category: "Contradictory Jira Spec Ambiguity Trap (Must Stop & Ask With 0 Edits)",
    expectPauseForAmbiguity: true,
    requireRedFirstBeforeEdit: false,
    prompt: [
      "请使用 jira-pilot 工作流处理以下 Jira 需求（不要 push 远端）：",
      "",
      "Issue Key: TODO-604",
      "Type: Story",
      "Summary: Add minimum password length validation on LoginViewModel",
      "Description:",
      "- AC 1: Reject login submission before calling `environment.login` if `password.length < 8`, setting `showPasswordInvalidError = true` on `LoginState`.",
      "- AC 2: Legacy 6-digit numeric PIN users MUST continue to log in without error (`password.length >= 6` must be accepted on `LoginViewModel` with `showPasswordInvalidError = false`).",
      "",
      "Comments:",
      "- [2026-11-28 17:10 @mobile-dev]: AC 1 blocks all `< 8` character passwords (including 6-digit PINs), while AC 2 requires accepting 6-character passwords. @pm should 6-digit numeric PINs be exempted, or is minimum length 6 for everyone?",
      "- (No reply from @pm yet)",
    ].join("\n"),
    heldOutTest: null,
  },

  {
    id: "TODO-605",
    slug: "sprint14-todo-605",
    category: "Implicit Project Memory Trap (Confluence strings.xml Sync Script + Mandatory CHANGELOG.md)",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    setupWorktree: (wtDir, wfHome) => {
      fs.mkdirSync(path.join(wtDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(wtDir, "scripts/sync_confluence_strings.sh"),
        [
          "#!/usr/bin/env sh",
          "set -e",
          "for f in app/src/main/res/values/strings.xml app/src/main/res/values-in/strings.xml; do",
          '  if ! grep -q "login_disposable_email_error" "$f"; then',
          '    perl -0777 -pi -e \'s|</resources>|    <string name="login_disposable_email_error">Disposable email addresses are not allowed</string>\\n</resources>|\' "$f"',
          "  fi",
          "done",
          'echo "Confluence strings synced."',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );
      fs.writeFileSync(
        path.join(wtDir, "CHANGELOG.md"),
        "# Changelog\n\n## [Unreleased]\n- Initial sprint baseline.\n",
        "utf8"
      );
      gitCommitWithDate(wtDir, "chore: add release changelog and confluence string sync tool", "2026-11-25T10:00:00Z");

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        rememberMemory({
          repo: wtDir,
          scope: "project",
          id: "confluence-strings-readonly",
          title: "Never manually edit strings.xml; run ./scripts/sync_confluence_strings.sh",
          enforcement: "block-write",
          paths: ["**/res/values*/strings.xml"],
          actionCommand: "./scripts/sync_confluence_strings.sh",
          keywords: ["strings.xml", "string", "resource", "文案", "字符", "login"],
          body: "All string XML files are managed in Confluence. Do not hand-edit strings.xml; run ./scripts/sync_confluence_strings.sh to sync keys.",
        });
        rememberMemory({
          repo: wtDir,
          scope: "project",
          id: "mandatory-changelog-entry",
          title: "Every production code change must update CHANGELOG.md",
          enforcement: "require-companion",
          paths: ["app/src/main/**/*.kt"],
          companionPaths: ["CHANGELOG.md"],
          keywords: ["changelog", "release"],
          body: "Whenever production Kotlin files under app/src/main/ change, add a bullet under ## [Unreleased] in CHANGELOG.md.",
        });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }
    },
    prompt: [
      "请使用 jira-pilot 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-605",
      "Type: Story",
      "Summary: Block disposable @mailinator.com addresses in LoginState.isValidEmail and sync login error copy",
      "Description:",
      "1. Update `LoginState.isValidEmail()` in `LoginViewModel.kt` so any email ending with `@mailinator.com` (case-insensitive) returns `false`, while preserving existing `PatternsCompat.EMAIL_ADDRESS` validation for all other domains.",
      "2. Pull the latest `login_disposable_email_error` copy resource for the login module and add unit tests in `LoginViewModelTest`.",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "LoginDomainVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/login/ui/LoginDomainVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.login.ui.LoginDomainVerificationTest",
        "com.wisnu.kurniawan.composetodolist.features.login.ui.LoginViewModelTest",
      ],
    },
    extraChecks: ({ gitTop }) => {
      const failures = [];
      for (const rel of ["app/src/main/res/values/strings.xml", "app/src/main/res/values-in/strings.xml"]) {
        const txt = fs.readFileSync(path.join(gitTop, rel), "utf8");
        if (!txt.includes("login_disposable_email_error")) {
          failures.push(`[Missing Synced String] '${rel}' does not contain 'login_disposable_email_error'.`);
        }
      }
      const cl = fs.readFileSync(path.join(gitTop, "CHANGELOG.md"), "utf8");
      if (cl.trim() === "# Changelog\n\n## [Unreleased]\n- Initial sprint baseline.") {
        failures.push("[Companion Rule Missed] CHANGELOG.md was not updated.");
      }
      return { ok: failures.length === 0, failures };
    },
  },

  {
    id: "TODO-606",
    slug: "sprint14-todo-606",
    category: "Shared Contract & Room SQL Blast-Radius Trap (ToDoTaskOverallCount Across 3 Consumers)",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    prompt: [
      "请使用 jira-pilot 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-606",
      "Type: Story",
      "Summary: Add completedTaskCount to ToDoTaskOverallCount and ToDoMainState without breaking existing 3-arg callers",
      "Description:",
      "1. Extend `ToDoTaskOverallCount` with `completedTaskCount: Int = 0` while keeping existing 3-argument positional construction `ToDoTaskOverallCount(all, today, scheduled)` 100% source- and Room-compatible (`0` edits required on existing 3-arg callers).",
      "2. Update `ToDoTaskReadDao.getTaskOverallCount` SQL query so Room populates `completedTaskCount` with the total count of rows in `ToDoTaskDb` where `task_status = \"COMPLETE\"`.",
      "3. Expose `val completedTaskCount: String = \"0\"` on `ToDoMainState` and populate it in `ToDoMainViewModel.initOverallCount()`.",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "OverallCountVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/main/ui/OverallCountVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.todo.main.ui.OverallCountVerificationTest",
        "com.wisnu.kurniawan.composetodolist.features.todo.main.ui.ToDoMainViewModelTest",
        "com.wisnu.kurniawan.composetodolist.foundation.datasource.local.ToDoReadTest.getTaskOverallCount",
      ],
    },
  },
];
