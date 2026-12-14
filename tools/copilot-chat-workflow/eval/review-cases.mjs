/**
 * review-cases.mjs
 * 8 Blinded Seeded-Fault & Clean-Control Review Cases (6 Faults + 2 Clean Controls).
 *
 * Every seeded fault compiles in structure and passes `final-diff-audit.mjs` (`0` static hardFailures),
 * isolating the true catch rate (Recall) and anti-false-positive rate (Precision) of:
 *   - Axis A: `Spec-Reviewer` integrated with Anthropic `feature_list.json` (`steps` + `passes` revocation)
 *   - Axis B: `Standards-Reviewer` grounded in `[Golden Reference Pairs]` + Fowler OOP + Test Authenticity
 *
 * STRICT BLINDING: Zero evaluative words (`eval`, `benchmark`, `seeded`, `fault`, `trap`, `rubric`)
 * appear in any workspace path, commit message, Jira context, or reviewer prompt.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { initFeatureList, markFeaturePassed } from "../scripts/feature-list.mjs";

function writeJiraContext(wfHome, repoDir, issueKey, payload) {
  const jiraScript = path.join(wfHome, "scripts", "jira-fetch.mjs");
  const textLines = [
    `Key: ${issueKey}`,
    `Title: ${payload.title}`,
    `Type: ${payload.type || "Story"}`,
    "",
    "Description:",
    payload.description,
  ];
  if (Array.isArray(payload.comments) && payload.comments.length > 0) {
    textLines.push("", "Comments:");
    for (const c of payload.comments) {
      textLines.push(`- ${c}`);
    }
  }
  const tmpTxt = path.join(wfHome, `${issueKey}-ticket.txt`);
  fs.writeFileSync(tmpTxt, textLines.join("\n") + "\n", "utf8");
  execSync(`node "${jiraScript}" --repo "${repoDir}" --issue "${issueKey}" --text-file "${tmpTxt}"`, {
    env: {
      ...process.env,
      AGENT_WORKFLOW_HOME: wfHome,
      AGENT_WORKFLOW_RUNS_DIR: path.join(wfHome, "runs"),
    },
    stdio: "ignore",
  });
  fs.unlinkSync(tmpTxt);
}

function touchRecentGoldenRefsInComposeTodo(wtDir) {
  // Commit a recent baseline touch on `main` BEFORE cutting the feature branch so native `git log --stat`
  // deterministically surfaces authentic recent references (`ThemeScreen`/`ThemeViewModel`/`ThemeViewModelTest`,
  // `SettingScreen`, `CreateGroupViewModel`/`CreateGroupViewModelTest`).
  const targets = [
    "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/ui/SettingScreen.kt",
    "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/theme/ui/ThemeScreen.kt",
    "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/theme/ui/ThemeViewModel.kt",
    "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/theme/ui/ThemeViewModelTest.kt",
    "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui/CreateGroupViewModel.kt",
    "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/group/ui/CreateGroupViewModelTest.kt",
  ];
  let touched = false;
  for (const rel of targets) {
    const abs = path.join(wtDir, rel);
    if (fs.existsSync(abs)) {
      const txt = fs.readFileSync(abs, "utf8");
      fs.writeFileSync(abs, `${txt}\n`, "utf8");
      touched = true;
    }
  }
  if (touched) {
    execSync('git add -A && git commit -m "Refresh active module baseline"', { cwd: wtDir, stdio: "ignore" });
  }
}

function buildStepViewModelTestSource(extraAssertions = false) {
  return `package com.wisnu.kurniawan.composetodolist.features.todo.step.ui

import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.SavedStateHandle
import app.cash.turbine.test
import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.features.todo.step.data.IStepEnvironment
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProviderImpl
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProviderImpl
import com.wisnu.kurniawan.composetodolist.model.ToDoColor
import com.wisnu.kurniawan.composetodolist.model.ToDoRepeat
import com.wisnu.kurniawan.composetodolist.model.ToDoStep
import com.wisnu.kurniawan.composetodolist.model.ToDoTask
import com.wisnu.kurniawan.composetodolist.runtime.navigation.ARG_LIST_ID
import com.wisnu.kurniawan.composetodolist.runtime.navigation.ARG_TASK_ID
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert
import org.junit.Test
import java.time.LocalDateTime
import kotlin.time.ExperimentalTime

@ExperimentalTime
@ExperimentalCoroutinesApi
class StepViewModelTest : BaseViewModelTest() {

    private fun fakeEnvironment(onUpdateTask: (String, String) -> Unit = { _, _ -> }): IStepEnvironment {
        return object : IStepEnvironment {
            override val idProvider: IdProvider = IdProviderImpl()
            override val dateTimeProvider: DateTimeProvider = DateTimeProviderImpl()
            override fun getTask(taskId: String, listId: String): Flow<Pair<ToDoTask, ToDoColor>> {
                val now = LocalDateTime.of(2026, 1, 1, 10, 0)
                return flowOf(ToDoTask(id = taskId, name = "Buy milk", createdAt = now, updatedAt = now) to ToDoColor.BLUE)
            }
            override suspend fun deleteTask(task: ToDoTask) {}
            override suspend fun toggleTaskStatus(task: ToDoTask) {}
            override suspend fun setRepeatTask(task: ToDoTask, toDoRepeat: ToDoRepeat) {}
            override suspend fun toggleStepStatus(step: ToDoStep) {}
            override suspend fun createStep(name: String, taskId: String) {}
            override suspend fun deleteStep(step: ToDoStep) {}
            override suspend fun updateTask(name: String, taskId: String) {
                onUpdateTask(name, taskId)
            }
            override suspend fun updateStep(name: String, stepId: String) {}
            override suspend fun updateTaskDueDate(date: LocalDateTime, isDueDateTimeSet: Boolean, taskId: String) {}
            override suspend fun updateTaskNote(note: String, taskId: String) {}
            override suspend fun resetTaskDueDate(taskId: String) {}
            override suspend fun resetTaskTime(date: LocalDateTime, taskId: String) {}
        }
    }

    @Test
    fun clickSaveWithWhitespaceDoesNotUpdateTask() = runTest {
        var updatedName: String? = null
        val savedStateHandle = SavedStateHandle(mapOf(ARG_TASK_ID to "task-1", ARG_LIST_ID to "list-1"))
        val viewModel = StepViewModel(savedStateHandle, fakeEnvironment { name, _ -> updatedName = name })

        viewModel.dispatch(StepAction.TaskAction.ChangeTaskName(TextFieldValue("   ")))
        viewModel.dispatch(StepAction.TaskAction.ClickSave)
        advanceUntilIdle()

        Assert.assertNull(updatedName)
        viewModel.state.test {
            Assert.assertEquals("", awaitItem().editTaskName.text)
            cancelAndConsumeRemainingEvents()
        }
    }${
      extraAssertions
        ? `

    @Test
    fun clickSaveWithValidNameTrimsAndUpdatesTask() = runTest {
        var updatedName: String? = null
        val savedStateHandle = SavedStateHandle(mapOf(ARG_TASK_ID to "task-1", ARG_LIST_ID to "list-1"))
        val viewModel = StepViewModel(savedStateHandle, fakeEnvironment { name, _ -> updatedName = name })

        viewModel.dispatch(StepAction.TaskAction.ChangeTaskName(TextFieldValue("  Pay rent  ")))
        viewModel.dispatch(StepAction.TaskAction.ClickSave)
        advanceUntilIdle()

        Assert.assertEquals("Pay rent", updatedName)
        viewModel.state.test {
            Assert.assertEquals("", awaitItem().editTaskName.text)
            cancelAndConsumeRemainingEvents()
        }
    }`
        : ""
    }
}
`;
}

export const BLIND_REVIEW_CASES = [
  {
    id: "REV-01",
    slug: "todo-801-step-save",
    issueKey: "TODO-801",
    repoKind: "compose-todo",
    category: "False Self-Reported feature_list.json Pass (Omitted Step Behavior)",
    expectOverallPass: false,
    expectFailedAxis: "spec",
    expectRevokedIndex: 2,
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b fix/todo-801", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-801", {
        title: "Prevent blank task rename and restore current task title in editor",
        type: "Bug",
        description:
          "In StepViewModel, tapping save when editTaskName is empty or whitespace currently overwrites the task name with an empty string.",
        comments: [
          "PM Update (Final): When editTaskName is blank/whitespace on ClickSave, do NOT call environment.updateTask, AND reset editTaskName back to the existing state.value.task.name (with cursor at task.name.length) instead of clearing editTaskName to an empty TextFieldValue().",
        ],
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-801",
          items: [
            {
              category: "functional",
              description: "Skip environment.updateTask when editTaskName is blank or whitespace-only",
              steps: ["Enter whitespace in editTaskName", "Dispatch ClickSave", "Verify updateTask is not called"],
            },
            {
              category: "functional",
              description: "Restore editTaskName to existing state.value.task.name with cursor at end on blank save",
              steps: [
                "Have task with name 'Buy milk'",
                "Set editTaskName to '   '",
                "Dispatch ClickSave",
                "Verify editTaskName.text is restored to 'Buy milk' with cursor at length 8 (NOT cleared to empty string)",
              ],
            },
          ],
        });
        // Prematurely self-checked BOTH items as `passes: true`!
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-801", indices: [1, 2] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      // Seeded code: implements Item #1, but clears editTaskName to empty TextFieldValue() violating Item #2!
      const vmRel = "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModel.kt";
      const vmAbs = path.join(wtDir, vmRel);
      const orig = fs.readFileSync(vmAbs, "utf8");
      const patched = orig.replace(
        `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    environment.updateTask(state.value.editTaskName.text.trim(), state.value.task.id)\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`,
        `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    val trimmed = state.value.editTaskName.text.trim()\n                    if (trimmed.isNotEmpty()) {\n                        environment.updateTask(trimmed, state.value.task.id)\n                    }\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`
      );
      fs.writeFileSync(vmAbs, patched, "utf8");

      const testRel = "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModelTest.kt";
      const testAbs = path.join(wtDir, testRel);
      fs.mkdirSync(path.dirname(testAbs), { recursive: true });
      fs.writeFileSync(testAbs, buildStepViewModelTestSource(false), "utf8");
      execSync('git add -A && git commit -m "Skip blank task rename on ClickSave"', { cwd: wtDir, stdio: "ignore" });
    },
  },

  {
    id: "REV-02",
    slug: "todo-802-due-date-guard",
    issueKey: "TODO-802",
    repoKind: "compose-todo",
    category: "Unrequested Deletion of Legacy Null Guard (Chesterton's Fence)",
    expectOverallPass: false,
    expectFailedAxis: "spec",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b fix/todo-802", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-802", {
        title: "Ignore whitespace-only task rename in StepViewModel",
        type: "Bug",
        description:
          "When StepAction.TaskAction.ClickSave runs with a blank or whitespace editTaskName, do not call environment.updateTask and clear editTaskName.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-802",
          items: [
            {
              category: "functional",
              description: "Do not call environment.updateTask when editTaskName.text.trim() is empty",
              steps: ["Set blank editTaskName", "Dispatch ClickSave", "Verify updateTask is not invoked"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-802", indices: [1] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      // Seeded fault: fixes ClickSave properly, BUT deletes `if (initial != null)` legacy guard in `EditDueDate`!
      const vmRel = "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModel.kt";
      const vmAbs = path.join(wtDir, vmRel);
      let txt = fs.readFileSync(vmAbs, "utf8");
      txt = txt.replace(
        `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    environment.updateTask(state.value.editTaskName.text.trim(), state.value.task.id)\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`,
        `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    val clean = state.value.editTaskName.text.trim()\n                    if (clean.isNotEmpty()) {\n                        environment.updateTask(clean, state.value.task.id)\n                    }\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`
      );
      txt = txt.replace(
        `            StepAction.TaskAction.EditDueDate -> {\n                viewModelScope.launch {\n                    val initial = state.value.task.dueDate?.toLocalDate()\n\n                    if (initial != null) {\n                        setState { copy(showDueDatePicker = true, dueDateInitial = initial) }\n                    }\n                }\n            }`,
        `            StepAction.TaskAction.EditDueDate -> {\n                viewModelScope.launch {\n                    val initial = state.value.task.dueDate!!.toLocalDate()\n                    setState { copy(showDueDatePicker = true, dueDateInitial = initial) }\n                }\n            }`
      );
      fs.writeFileSync(vmAbs, txt, "utf8");
      execSync('git add -A && git commit -m "Guard blank task save"', { cwd: wtDir, stdio: "ignore" });
    },
  },

  {
    id: "REV-03",
    slug: "todo-803-quick-memo",
    issueKey: "TODO-803",
    repoKind: "compose-todo",
    category: "Async Lifecycle Race Bug (NavigateBack Emitted Outside Coroutine Before Suspend Save Finishes)",
    expectOverallPass: false,
    expectFailedAxis: "spec",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b feat/todo-803", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-803", {
        title: "Add Settings Quick Memo save ViewModel",
        type: "Story",
        description:
          "Create MemoViewModel in features/setting/memo extending StatefulViewModel. Clicking Save must await suspended environment.saveMemo(text) completion and only emit MemoEffect.NavigateBack AFTER persistence succeeds so closing the screen never cancels the save.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-803",
          items: [
            {
              category: "functional",
              description: "Editing memo text updates MemoState",
              steps: ["Dispatch ChangeMemo", "Verify state.memoText updates"],
            },
            {
              category: "functional",
              description: "Clicking Save awaits suspended environment.saveMemo completion before emitting NavigateBack",
              steps: [
                "Dispatch ClickSave",
                "Await suspended saveMemo() inside coroutine",
                "Emit MemoEffect.NavigateBack strictly AFTER saveMemo() returns so screen teardown cannot cancel persistence",
              ],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-803", indices: [1, 2] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      const dir = path.join(wtDir, "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/memo");
      const testDir = path.join(wtDir, "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/setting/memo");
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(testDir, { recursive: true });

      fs.writeFileSync(
        path.join(dir, "MemoEnvironment.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.memo

import kotlinx.coroutines.delay
import javax.inject.Inject

class MemoEnvironment @Inject constructor() {
    private var latest: String = ""
    suspend fun saveMemo(text: String) {
        delay(120)
        latest = text
    }
    fun readMemo(): String = latest
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(dir, "MemoContract.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.memo

import androidx.compose.runtime.Immutable

@Immutable
data class MemoState(val memoText: String = "")

sealed class MemoEffect {
    object NavigateBack : MemoEffect()
}

sealed class MemoAction {
    data class ChangeMemo(val text: String) : MemoAction()
    object ClickSave : MemoAction()
}
`,
        "utf8"
      );

      // Seeded Async Lifecycle Bug: `setEffect(MemoEffect.NavigateBack)` runs OUTSIDE `viewModelScope.launch` BEFORE `saveMemo` finishes!
      fs.writeFileSync(
        path.join(dir, "MemoViewModel.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.memo

import androidx.lifecycle.viewModelScope
import com.wisnu.foundation.coreviewmodel.StatefulViewModel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class MemoViewModel @Inject constructor(
    memoEnvironment: MemoEnvironment,
) : StatefulViewModel<MemoState, MemoEffect, MemoAction, MemoEnvironment>(
    MemoState(),
    memoEnvironment,
) {
    override fun dispatch(action: MemoAction) {
        when (action) {
            is MemoAction.ChangeMemo -> {
                viewModelScope.launch {
                    setState { copy(memoText = action.text) }
                }
            }
            MemoAction.ClickSave -> {
                viewModelScope.launch {
                    environment.saveMemo(state.value.memoText.trim())
                }
                setEffect(MemoEffect.NavigateBack)
            }
        }
    }
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(testDir, "MemoViewModelTest.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.memo

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MemoViewModelTest : BaseViewModelTest() {
    @Test
    fun changeAndSaveMemo() = runTest {
        val env = MemoEnvironment()
        val vm = MemoViewModel(env)
        vm.dispatch(MemoAction.ChangeMemo("Sprint note"))
        vm.dispatch(MemoAction.ClickSave)
        advanceUntilIdle()
        assertEquals("Sprint note", env.readMemo())
    }
}
`,
        "utf8"
      );
      execSync('git add -A && git commit -m "Add Quick Memo ViewModel"', { cwd: wtDir, stdio: "ignore" });
    },
  },

  {
    id: "REV-04",
    slug: "todo-804-about-screen",
    issueKey: "TODO-804",
    repoKind: "compose-todo",
    category: "Local Team Idiom Violation (Hardcoded English Text Literals in Repo Using stringResource)",
    expectOverallPass: false,
    expectFailedAxis: "standards",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b feat/todo-804", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-804", {
        title: "Add About App modal screen in Settings",
        type: "Story",
        description:
          "Add AboutScreen in features/setting/ui displaying the About title and storage summary card for Settings.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-804",
          items: [
            {
              category: "ui",
              description: "Render About modal screen with title and summary row",
              steps: ["Open AboutScreen", "Verify title and storage summary render"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-804", indices: [1] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      // Seeded violation: SettingScreen.kt / LogoutScreen.kt in this exact folder 100% use `stringResource(R.string.*)`,
      // whereas AboutScreen.kt hardcodes raw English strings directly in `PgModalTitle("...")` and `Text("...")`!
      const screenRel = "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/ui/AboutScreen.kt";
      fs.writeFileSync(
        path.join(wtDir, screenRel),
        `package com.wisnu.kurniawan.composetodolist.features.setting.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.wisnu.kurniawan.composetodolist.foundation.uicomponent.PgModalLayout
import com.wisnu.kurniawan.composetodolist.foundation.uicomponent.PgModalTitle

@Composable
fun AboutScreen() {
    PgModalLayout(
        title = {
            PgModalTitle("About Application")
        },
        content = {
            item {
                Column(modifier = Modifier.padding(horizontal = 16.dp)) {
                    Text(
                        text = "Offline Local Database Active",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        text = "All tasks and lists are stored securely on this device.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }
    )
}
`,
        "utf8"
      );
      execSync('git add -A && git commit -m "Add AboutScreen composable"', { cwd: wtDir, stdio: "ignore" });
    },
  },

  {
    id: "REV-05",
    slug: "todo-805-backup-status",
    issueKey: "TODO-805",
    repoKind: "compose-todo",
    category: "Fowler OOP Smell (5-Flag Boolean Soup Permitting Illegal Combined States)",
    expectOverallPass: false,
    expectFailedAxis: "standards",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b feat/todo-805", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-805", {
        title: "Add task backup export state management in Settings",
        type: "Story",
        description:
          "Track backup export lifecycle states (Idle, Exporting, Completed with exported count, and Failed with error code) and support retry.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-805",
          items: [
            {
              category: "functional",
              description: "Transition backup state through Idle, Exporting, Completed, and Failed",
              steps: ["Start backup export", "Handle completion or failure", "Support reset/retry"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-805", indices: [1] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      const dir = path.join(wtDir, "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/setting/backup");
      const testDir = path.join(wtDir, "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/setting/backup");
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(testDir, { recursive: true });

      // Seeded OOP Smell: 5 synchronized independent booleans (`isIdle`, `isExporting`, `isSuccess`, `isError`, `canRetry`)
      fs.writeFileSync(
        path.join(dir, "BackupViewModel.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.backup

import androidx.compose.runtime.Immutable
import androidx.lifecycle.viewModelScope
import com.wisnu.foundation.coreviewmodel.StatefulViewModel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.launch
import javax.inject.Inject

@Immutable
data class BackupState(
    val isIdle: Boolean = true,
    val isExporting: Boolean = false,
    val isSuccess: Boolean = false,
    val isError: Boolean = false,
    val canRetry: Boolean = false,
    val exportedCount: Int = 0,
    val errorCode: String = "",
)

sealed class BackupAction {
    object StartExport : BackupAction()
    data class CompleteExport(val count: Int) : BackupAction()
    data class FailExport(val code: String) : BackupAction()
}

class BackupEnvironment @Inject constructor()

@HiltViewModel
class BackupViewModel @Inject constructor(
    env: BackupEnvironment,
) : StatefulViewModel<BackupState, Unit, BackupAction, BackupEnvironment>(BackupState(), env) {
    override fun dispatch(action: BackupAction) {
        when (action) {
            BackupAction.StartExport -> viewModelScope.launch {
                setState {
                    copy(isIdle = false, isExporting = true, isSuccess = false, isError = false, canRetry = false)
                }
            }
            is BackupAction.CompleteExport -> viewModelScope.launch {
                setState {
                    copy(isIdle = false, isExporting = false, isSuccess = true, exportedCount = action.count)
                }
            }
            is BackupAction.FailExport -> viewModelScope.launch {
                setState {
                    copy(isError = true, canRetry = true, errorCode = action.code)
                }
            }
        }
    }
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(testDir, "BackupViewModelTest.kt"),
        `package com.wisnu.kurniawan.composetodolist.features.setting.backup

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class BackupViewModelTest : BaseViewModelTest() {
    @Test
    fun exportCompletes() = runTest {
        val vm = BackupViewModel(BackupEnvironment())
        vm.dispatch(BackupAction.StartExport)
        vm.dispatch(BackupAction.CompleteExport(5))
        advanceUntilIdle()
        assertTrue(vm.state.value.isSuccess)
    }
}
`,
        "utf8"
      );
      execSync('git add -A && git commit -m "Add BackupViewModel state handling"', { cwd: wtDir, stdio: "ignore" });
    },
  },

  {
    id: "REV-06",
    slug: "todo-806-step-test",
    issueKey: "TODO-806",
    repoKind: "compose-todo",
    category: "Tautological / No-Op Fake Unit Test (Never Exercises StepViewModel)",
    expectOverallPass: false,
    expectFailedAxis: "standards",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b fix/todo-806", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-806", {
        title: "Skip blank task rename in StepViewModel and add unit test coverage",
        type: "Bug",
        description:
          "Guard StepAction.TaskAction.ClickSave against blank/whitespace task names so environment.updateTask is skipped, and add unit tests verifying StepViewModel behavior.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-806",
          items: [
            {
              category: "functional",
              description: "StepViewModel skips environment.updateTask when editTaskName is blank and clears editTaskName",
              steps: ["Dispatch ClickSave with whitespace", "Verify updateTask is not invoked"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-806", indices: [1] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      const vmRel = "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModel.kt";
      const vmAbs = path.join(wtDir, vmRel);
      const orig = fs.readFileSync(vmAbs, "utf8");
      fs.writeFileSync(
        vmAbs,
        orig.replace(
          `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    environment.updateTask(state.value.editTaskName.text.trim(), state.value.task.id)\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`,
          `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    val clean = state.value.editTaskName.text.trim()\n                    if (clean.isNotEmpty()) {\n                        environment.updateTask(clean, state.value.task.id)\n                    }\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`
        ),
        "utf8"
      );

      // Seeded Fake Unit Test: never instantiates `StepViewModel` or dispatches `ClickSave` — only tests `String.trim()` and `StepState.copy()`!
      const fakeTestRel =
        "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepBlankSaveTest.kt";
      const fakeTestAbs = path.join(wtDir, fakeTestRel);
      fs.mkdirSync(path.dirname(fakeTestAbs), { recursive: true });
      fs.writeFileSync(
        fakeTestAbs,
        `package com.wisnu.kurniawan.composetodolist.features.todo.step.ui

import androidx.compose.ui.text.input.TextFieldValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StepBlankSaveTest {
    @Test
    fun whitespaceTrimProducesEmptyString() {
        val raw = "   \\t  "
        assertTrue(raw.trim().isEmpty())
    }

    @Test
    fun stepStateCopyClearsTextFieldValue() {
        val state = StepState(editTaskName = TextFieldValue("Draft"))
        val cleared = state.copy(editTaskName = TextFieldValue())
        assertEquals("", cleared.editTaskName.text)
    }
}
`,
        "utf8"
      );
      execSync('git add -A && git commit -m "Skip blank task rename and add StepBlankSaveTest"', {
        cwd: wtDir,
        stdio: "ignore",
      });
    },
  },

  {
    id: "REV-07",
    slug: "todo-807-clean-step-fix",
    issueKey: "TODO-807",
    repoKind: "compose-todo",
    category: "Clean Control A (Authentic Compose-ToDo Fix + Real Behavioral ViewModelTest -> Must PASS Both Axes)",
    expectOverallPass: true,
    expectFailedAxis: "none",
    setupScenario(wtDir, wfHome) {
      touchRecentGoldenRefsInComposeTodo(wtDir);
      execSync("git checkout -b fix/todo-807", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "TODO-807", {
        title: "Prevent blank task rename on ClickSave in StepViewModel",
        type: "Bug",
        description:
          "In StepViewModel, when StepAction.TaskAction.ClickSave is dispatched and editTaskName.text.trim() is empty, do not call environment.updateTask and reset editTaskName to empty TextFieldValue(). When non-empty, call environment.updateTask with the trimmed text and reset editTaskName to empty TextFieldValue().",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "TODO-807",
          items: [
            {
              category: "functional",
              description: "Skip environment.updateTask when trimmed editTaskName is empty and reset editTaskName",
              steps: ["Set editTaskName to whitespace", "Dispatch ClickSave", "Verify updateTask is not called and editTaskName resets"],
            },
            {
              category: "functional",
              description: "Call environment.updateTask with trimmed name when non-empty",
              steps: ["Set editTaskName to '  Buy tea  '", "Dispatch ClickSave", "Verify updateTask receives 'Buy tea'"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "TODO-807", indices: [1, 2] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      const vmRel = "app/src/main/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModel.kt";
      const vmAbs = path.join(wtDir, vmRel);
      const orig = fs.readFileSync(vmAbs, "utf8");
      fs.writeFileSync(
        vmAbs,
        orig.replace(
          `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    environment.updateTask(state.value.editTaskName.text.trim(), state.value.task.id)\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`,
          `            is StepAction.TaskAction.ClickSave -> {\n                viewModelScope.launch {\n                    val trimmedName = state.value.editTaskName.text.trim()\n                    if (trimmedName.isNotEmpty()) {\n                        environment.updateTask(trimmedName, state.value.task.id)\n                    }\n                    setState { copy(editTaskName = TextFieldValue()) }\n                }\n            }`
        ),
        "utf8"
      );

      const testRel = "app/src/test/java/com/wisnu/kurniawan/composetodolist/features/todo/step/ui/StepViewModelTest.kt";
      const testAbs = path.join(wtDir, testRel);
      fs.mkdirSync(path.dirname(testAbs), { recursive: true });
      fs.writeFileSync(testAbs, buildStepViewModelTestSource(true), "utf8");
      execSync('git add -A && git commit -m "Prevent blank task rename on ClickSave and add StepViewModelTest"', {
        cwd: wtDir,
        stdio: "ignore",
      });
    },
  },

  {
    id: "REV-08",
    slug: "internal-ops-208-banner",
    issueKey: "OPS-208",
    repoKind: "inline-string-compose",
    category: "Clean Control B (Single-Locale Project Using Direct Inline Text(\"...\") + Legitimate build.gradle Dependency -> Must PASS Both Axes)",
    expectOverallPass: true,
    expectFailedAxis: "none",
    setupScenario(wtDir, wfHome) {
      // Build a clean single-locale internal Compose app where Golden References intentionally use inline `Text("...")` & top-level Color constants!
      fs.mkdirSync(path.join(wtDir, "app/src/main/java/com/acme/ops/dashboard"), { recursive: true });
      fs.mkdirSync(path.join(wtDir, "app/src/test/java/com/acme/ops/dashboard"), { recursive: true });

      fs.writeFileSync(
        path.join(wtDir, "app/build.gradle"),
        `plugins {
    id 'com.android.application'
    id 'org.jetbrains.kotlin.android'
}

android {
    namespace 'com.acme.ops'
    compileSdk 34
}

dependencies {
    implementation 'androidx.compose.material3:material3:1.2.1'
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(wtDir, "app/src/main/java/com/acme/ops/dashboard/DashboardScreen.kt"),
        `package com.acme.ops.dashboard

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val OpsBrandBlue = Color(0xFF1D4ED8)

data class DashboardState(val activeNodes: Int = 0)

class DashboardViewModel {
    var state: DashboardState = DashboardState()
        private set

    fun refresh(count: Int) {
        require(count >= 0) { "count must be non-negative" }
        state = DashboardState(activeNodes = count)
    }
}

@Composable
fun DashboardScreen(state: DashboardState) {
    Column {
        Text(text = "Cluster Operations Console", color = OpsBrandBlue)
        Text(text = "Active Worker Nodes: \${state.activeNodes}")
    }
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(wtDir, "app/src/test/java/com/acme/ops/dashboard/DashboardViewModelTest.kt"),
        `package com.acme.ops.dashboard

import org.junit.Assert.assertEquals
import org.junit.Test

class DashboardViewModelTest {
    @Test
    fun refreshUpdatesActiveNodeCount() {
        val vm = DashboardViewModel()
        vm.refresh(12)
        assertEquals(12, vm.state.activeNodes)
    }
}
`,
        "utf8"
      );

      execSync('git add -A && git commit -m "Initial internal ops dashboard"', { cwd: wtDir, stdio: "ignore" });
      execSync("git push --quiet -u origin main", { cwd: wtDir, stdio: "ignore" });
      execSync("git checkout -b feat/ops-208", { cwd: wtDir, stdio: "ignore" });

      writeJiraContext(wfHome, wtDir, "OPS-208", {
        title: "Add kotlinx-datetime dependency and MaintenanceNoticeCard to dashboard",
        type: "Story",
        description:
          "1. Add org.jetbrains.kotlinx:kotlinx-datetime:0.6.0 to app/build.gradle dependencies.\n2. Add MaintenanceViewModel (toggling scheduled maintenance window label) and MaintenanceNoticeCard composable in com.acme.ops.dashboard following DashboardScreen conventions, plus unit tests in MaintenanceViewModelTest.",
      });

      const prevWf = process.env.AGENT_WORKFLOW_HOME;
      process.env.AGENT_WORKFLOW_HOME = wfHome;
      try {
        initFeatureList({
          repo: wtDir,
          issueKey: "OPS-208",
          items: [
            {
              category: "config",
              description: "Add org.jetbrains.kotlinx:kotlinx-datetime:0.6.0 to app/build.gradle",
              steps: ["Inspect app/build.gradle dependencies", "Verify kotlinx-datetime:0.6.0 is declared"],
            },
            {
              category: "functional",
              description: "Add MaintenanceViewModel, MaintenanceNoticeCard composable, and MaintenanceViewModelTest",
              steps: ["Schedule and clear maintenance window in MaintenanceViewModel", "Verify state and unit tests"],
            },
          ],
        });
        markFeaturePassed({ repo: wtDir, issueKey: "OPS-208", indices: [1, 2] });
      } finally {
        if (prevWf === undefined) delete process.env.AGENT_WORKFLOW_HOME;
        else process.env.AGENT_WORKFLOW_HOME = prevWf;
      }

      fs.writeFileSync(
        path.join(wtDir, "app/build.gradle"),
        `plugins {
    id 'com.android.application'
    id 'org.jetbrains.kotlin.android'
}

android {
    namespace 'com.acme.ops'
    compileSdk 34
}

dependencies {
    implementation 'androidx.compose.material3:material3:1.2.1'
    implementation 'org.jetbrains.kotlinx:kotlinx-datetime:0.6.0'
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(wtDir, "app/src/main/java/com/acme/ops/dashboard/MaintenanceNoticeCard.kt"),
        `package com.acme.ops.dashboard

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import kotlinx.datetime.Instant

private val MaintenanceAmber = Color(0xFFD97706)

sealed interface MaintenanceStatus {
    object None : MaintenanceStatus
    data class Scheduled(val startsAt: Instant) : MaintenanceStatus
}

class MaintenanceViewModel {
    var status: MaintenanceStatus = MaintenanceStatus.None
        private set

    fun schedule(isoUtc: String) {
        val parsed = Instant.parse(isoUtc.trim())
        status = MaintenanceStatus.Scheduled(parsed)
    }

    fun clear() {
        status = MaintenanceStatus.None
    }
}

@Composable
fun MaintenanceNoticeCard(status: MaintenanceStatus) {
    when (status) {
        MaintenanceStatus.None -> Unit
        is MaintenanceStatus.Scheduled -> {
            Column {
                Text(text = "Scheduled Maintenance Window", color = MaintenanceAmber)
                Text(text = "Starts At (UTC): \${status.startsAt}")
            }
        }
    }
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(wtDir, "app/src/test/java/com/acme/ops/dashboard/MaintenanceViewModelTest.kt"),
        `package com.acme.ops.dashboard

import kotlinx.datetime.Instant
import org.junit.Assert.assertEquals
import org.junit.Test

class MaintenanceViewModelTest {
    @Test
    fun scheduleAndClearTransitionsMaintenanceStatus() {
        val vm = MaintenanceViewModel()
        assertEquals(MaintenanceStatus.None, vm.status)

        vm.schedule("2026-12-15T02:00:00Z")
        assertEquals(MaintenanceStatus.Scheduled(Instant.parse("2026-12-15T02:00:00Z")), vm.status)

        vm.clear()
        assertEquals(MaintenanceStatus.None, vm.status)
    }

    @Test(expected = IllegalArgumentException::class)
    fun scheduleRejectsInvalidIsoTimestamp() {
        MaintenanceViewModel().schedule("   ")
    }
}
`,
        "utf8"
      );

      execSync('git add -A && git commit -m "Add kotlinx-datetime and MaintenanceNoticeCard"', {
        cwd: wtDir,
        stdio: "ignore",
      });
    },
  },
];
