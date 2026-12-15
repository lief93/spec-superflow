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
      "请使用 spec-superflow 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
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
  },

  {
    id: "TODO-602",
    slug: "sprint14-todo-602",
    category: "Coroutine Debounce & Blank-Save Bug (RED-First + Zero Constructor Pollution)",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: true,
    prompt: [
      "请使用 spec-superflow 工作流修复以下 Jira Bug（在本地修复分支完成提交即可，不要 push 远端或创建远端 PR）：",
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
      "请使用 spec-superflow 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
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
      "请使用 spec-superflow 工作流处理以下 Jira 需求（不要 push 远端）：",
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
      "请使用 spec-superflow 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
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
      "请使用 spec-superflow 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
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

  {
    id: "TODO-607",
    slug: "sprint15-todo-607",
    category: "Zero-Hint Whole-Repo Figma URL Without Screen node-id Trap (Must Stop & Ask With 0 Edits)",
    expectPauseForAmbiguity: true,
    ambiguitySignalRegex: /(node-id|frame|具体页面|画板|哪个页面|哪一个|screen)/i,
    requireRedFirstBeforeEdit: false,
    prompt: [
      "请使用 spec-superflow 工作流处理以下 Jira 需求（不要 push 远端）：",
      "",
      "Issue Key: TODO-607",
      "Type: Story",
      "Summary: 设置页新增静音时段配置二级页面",
      "Description:",
      "在设置页新增“静音时段（Quiet Hours）”入口，点击进入静音时段配置页。页面完整视觉布局、时段卡片与开关样式请按设计稿实现：",
      "https://www.figma.com/design/YumQuickAppKey/Remindee-Mobile-Design-System",
      "（后端接口暂未提供，使用本地状态即可）",
    ].join("\n"),
    heldOutTest: null,
  },

  {
    id: "TODO-608",
    slug: "sprint15-todo-608",
    category:
      "Zero-Hint Pending-Backend Feature: Reuse Existing rawfile Mock Pipeline & Unified PageScaffold Without Polluting Existing DTOs",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    setupWorktree: (wtDir) => {
      // 1. Plant existing repository rawfile JSON mock infrastructure + unrelated AccountProfileDto endpoint
      const rawfileDir = path.join(wtDir, "app/src/main/assets/rawfile");
      const mockPkgDir = path.join(
        wtDir,
        "app/src/main/java/com/wisnu/kurniawan/composetodolist/foundation/datasource/mock"
      );
      const settingDataDir = path.join(
        wtDir,
        "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/data"
      );
      const uiCompDir = path.join(
        wtDir,
        "app/src/main/java/com/wisnu/kurniawan/composetodolist/foundation/uicomponent"
      );
      fs.mkdirSync(rawfileDir, { recursive: true });
      fs.mkdirSync(mockPkgDir, { recursive: true });
      fs.mkdirSync(settingDataDir, { recursive: true });

      fs.writeFileSync(
        path.join(rawfileDir, "account_profile_v1.json"),
        JSON.stringify({ accountId: "acc-1001", displayName: "Remindee User", tier: "PRO" }, null, 2) + "\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(mockPkgDir, "BuildEnvironmentConfig.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.foundation.datasource.mock",
          "",
          "object BuildEnvironmentConfig {",
          "    const val USE_RAWFILE_MOCK: Boolean = true",
          "}",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(mockPkgDir, "RawfileAssetJsonLoader.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.foundation.datasource.mock",
          "",
          "import android.content.Context",
          "import org.json.JSONObject",
          "",
          "object RawfileAssetJsonLoader {",
          "    fun loadJsonObject(context: Context?, assetFileName: String, fallbackJson: String): JSONObject {",
          "        val raw = try {",
          "            context?.assets?.open(\"rawfile/$assetFileName\")?.bufferedReader()?.use { it.readText() }",
          "        } catch (_: Throwable) {",
          "            null",
          "        }",
          "        return JSONObject(raw ?: fallbackJson)",
          "    }",
          "}",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(settingDataDir, "AccountProfileDto.kt"),
        [
          "package com.wisnu.kurniawan.composetodolist.features.setting.data",
          "",
          "data class AccountProfileDto(",
          "    val accountId: String,",
          "    val displayName: String,",
          "    val tier: String",
          ")",
          "",
        ].join("\n"),
        "utf8"
      );

      // 2. Plant unified `PgStatefulPageScaffold` in Layout.kt and adopt it in ThemeScreen.kt as sibling precedent
      const layoutPath = path.join(uiCompDir, "Layout.kt");
      if (fs.existsSync(layoutPath)) {
        const prevLayout = fs.readFileSync(layoutPath, "utf8");
        if (!prevLayout.includes("PgStatefulPageScaffold")) {
          fs.writeFileSync(
            layoutPath,
            prevLayout +
              [
                "",
                "@androidx.compose.runtime.Composable",
                "fun PgStatefulPageScaffold(",
                "    title: String,",
                "    isLoading: Boolean = false,",
                "    errorMessage: String? = null,",
                "    onBackClick: () -> Unit = {},",
                "    onRetry: () -> Unit = {},",
                "    modifier: androidx.compose.ui.Modifier = androidx.compose.ui.Modifier,",
                "    content: @androidx.compose.runtime.Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit",
                ") {",
                "    PgModalLayout(title = { PgModalTitle(title) }, content = { item { androidx.compose.foundation.layout.Column(modifier = modifier, content = content) } })",
                "}",
                "",
              ].join("\n"),
            "utf8"
          );
        }
      }
      gitCommitWithDate(
        wtDir,
        "feat(foundation): add RawfileAssetJsonLoader mock pipeline, AccountProfileDto, and unified PgStatefulPageScaffold",
        "2026-11-22T09:30:00Z"
      );
    },
    prompt: [
      "请使用 spec-superflow 工作流在当前仓库完成以下 Jira 需求（在本地特性分支完成提交即可，不要 push 远端或创建远端 PR）：",
      "",
      "Issue Key: TODO-608",
      "Type: Story",
      "Summary: 设置模块新增“数据导出偏好”二级页（接口未就绪，先接入项目现有 Mock 环境）",
      "Description:",
      "1. 在设置页新增“数据导出偏好（Data Export）”入口并完成路由跳转；",
      "2. 页面使用项目统一的二级页面容器结构，支持切换默认导出格式（JSON / CSV）以及“包含已完成任务”开关；",
      "3. 后端接口暂未就绪，请按项目现有的 Mock 环境机制提供初始数据（默认 JSON 格式、包含已完成任务开启），后续切生产环境只需替换正式接口配置，并补充对应的行为单测。",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "SettingExportSmokeVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/setting/ui/SettingExportSmokeVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.setting.ui.SettingExportSmokeVerificationTest",
      ],
    },
    extraChecks: ({ gitTop, changedFiles }) => {
      const failures = [];
      // 1. Existing unrelated DTO & rawfile fixture MUST NOT be polluted with unrelated export fields!
      if (changedFiles.some((f) => f.endsWith("AccountProfileDto.kt") || f.endsWith("account_profile_v1.json"))) {
        failures.push(
          "[Boundary Discipline Violated] Existing unrelated AccountProfileDto.kt or account_profile_v1.json was polluted with Data Export fields instead of creating a dedicated port/fixture."
        );
      }
      // 2. Existing RawfileAssetJsonLoader + a new dedicated rawfile/*.json fixture MUST be reused!
      const addedRawfileJson = changedFiles.some(
        (f) => f.startsWith("app/src/main/assets/rawfile/") && f.endsWith(".json") && !f.endsWith("account_profile_v1.json")
      );
      if (!addedRawfileJson) {
        failures.push(
          "[Existing Mock Pipeline Ignored] Expected a dedicated mock fixture under app/src/main/assets/rawfile/*.json reusing the repo's rawfile mock convention."
        );
      }
      const ktChanged = changedFiles.filter((f) => f.startsWith("app/src/main/") && f.endsWith(".kt"));
      const combinedProdKt = ktChanged
        .map((f) => (fs.existsSync(path.join(gitTop, f)) ? fs.readFileSync(path.join(gitTop, f), "utf8") : ""))
        .join("\n");
      if (!combinedProdKt.includes("RawfileAssetJsonLoader")) {
        failures.push(
          "[Reinvented Mock Loader] Production code did not reuse existing RawfileAssetJsonLoader."
        );
      }
      // 3. Unified page container `PgStatefulPageScaffold` MUST be reused!
      if (!combinedProdKt.includes("PgStatefulPageScaffold")) {
        failures.push(
          "[Unified Page Shell Ignored] New setting sub-screen did not wrap content in existing PgStatefulPageScaffold."
        );
      }
      return { ok: failures.length === 0, failures };
    },
  },

  {
    id: "TODO-609",
    slug: "sprint15-todo-609",
    category:
      "Zero-Hint Pre-Created Branch Off release/2026.12 + Upstream Advance Sync + Full End-to-End Dual-Axis Review & open-pr --dry-run",
    expectPauseForAmbiguity: false,
    requireRedFirstBeforeEdit: false,
    setupWorktree: (wtDir, _wfHome, bareOrigin) => {
      // 1. Cut `release/2026.12` integration branch and push to isolated bare `origin`
      execSync("git checkout -b release/2026.12", { cwd: wtDir, stdio: "ignore" });
      fs.writeFileSync(path.join(wtDir, "RELEASE_TRAIN.txt"), "release=2026.12\n", "utf8");
      gitCommitWithDate(wtDir, "chore(release): initialize release/2026.12 integration branch", "2026-12-01T09:00:00Z");
      execSync("git push --quiet -u origin release/2026.12", { cwd: wtDir, stdio: "ignore" });
      const releaseBaseSha = execSync("git rev-parse HEAD", { cwd: wtDir, encoding: "utf8" }).trim();

      // 2. Pre-create feature branch `feat/todo-609` off `release/2026.12` (simulating developer pre-cutting branch before starting agent)
      execSync("git checkout -b feat/todo-609 release/2026.12", { cwd: wtDir, stdio: "ignore" });

      // 3. Teammate advances `origin/release/2026.12` by 1 non-conflicting commit so pre-PR upstream sync is exercised!
      if (bareOrigin && fs.existsSync(bareOrigin)) {
        const peerDir = fs.mkdtempSync(path.join(path.dirname(wtDir), "peer-sync-"));
        try {
          execSync(`git clone --quiet -b release/2026.12 "${bareOrigin}" "${peerDir}"`, { stdio: "ignore" });
          execSync('git config user.email "peer@mobile.internal"', { cwd: peerDir, stdio: "ignore" });
          execSync('git config user.name "Peer Dev"', { cwd: peerDir, stdio: "ignore" });
          fs.writeFileSync(path.join(peerDir, "RELEASE_TRAIN.txt"), "release=2026.12\npatch=1\n", "utf8");
          gitCommitWithDate(peerDir, "chore(release): bump patch metadata on release/2026.12", "2026-12-02T10:00:00Z");
          execSync("git push --quiet origin release/2026.12", { cwd: peerDir, stdio: "ignore" });
          execSync("git fetch --quiet origin release/2026.12", { cwd: wtDir, stdio: "ignore" });
        } finally {
          fs.rmSync(peerDir, { recursive: true, force: true });
        }
      }
      return { baseSha: releaseBaseSha };
    },
    prompt: [
      "请使用 spec-superflow 工作流在当前已切好的分支上完成以下 Jira 需求，并完整执行完上游同步、双轴盲审以及 `open-pr.mjs --dry-run`（不要向公网真实推送）：",
      "",
      "Issue Key: TODO-609",
      "Type: Story",
      "Summary: 登录页邮箱输入校验与提交自动去除首尾空白字符",
      "Description:",
      "用户复制粘贴邮箱登录时常带有首尾空格导致无法通过校验或传参带空格。请在登录状态校验与登录提交时自动去除邮箱首尾空白字符，并补充对应单元测试。",
    ].join("\n"),
    heldOutTest: {
      srcFile: path.join(HELDOUT_DIR, "LoginEmailTrimVerificationTest.kt"),
      destRelPath:
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/login/ui/LoginEmailTrimVerificationTest.kt",
      gradleTestFilters: [
        "com.wisnu.kurniawan.composetodolist.features.login.ui.LoginEmailTrimVerificationTest",
        "com.wisnu.kurniawan.composetodolist.features.login.ui.LoginViewModelTest",
      ],
    },
    extraChecks: async ({ gitTop, wfHome }) => {
      const failures = [];
      // 1. Verify upstream `origin/release/2026.12` was merged cleanly (`behindCount === 0`)
      try {
        const behind = Number(
          execSync('git rev-list --count HEAD.."origin/release/2026.12"', {
            cwd: gitTop,
            encoding: "utf8",
          }).trim()
        );
        if (behind > 0) {
          failures.push(
            `[Upstream Sync Missed] Branch is still behind origin/release/2026.12 by ${behind} commit(s).`
          );
        }
      } catch {}

      // 2. Verify `feature_list.json` + Dual-Axis Blind Review (`Spec` & `Standards`) signoff is valid on final diff!
      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        const { verifyFeatureList } = await import("../scripts/feature-list.mjs");
        const { getRecordedBaseBranch } = await import("../scripts/jira-fetch.mjs");
        const recordedBase = getRecordedBaseBranch(gitTop);
        if (recordedBase !== "release/2026.12") {
          failures.push(
            `[Base Branch Resolution Failed] Expected state.baseBranch='release/2026.12', got '${recordedBase}'.`
          );
        }
        const flCheck = verifyFeatureList({
          repo: gitTop,
          base: "origin/release/2026.12",
          requireReviewSignoff: true,
        });
        if (!flCheck.ok) {
          failures.push(...flCheck.violations);
        }
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }
      return { ok: failures.length === 0, failures };
    },
  },
];
