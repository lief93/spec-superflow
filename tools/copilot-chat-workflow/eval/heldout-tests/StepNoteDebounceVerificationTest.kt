package com.wisnu.kurniawan.composetodolist.features.todo.step.ui

import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.SavedStateHandle
import com.wisnu.kurniawan.composetodolist.DateFactory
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Test
import java.time.LocalDateTime

@ExperimentalCoroutinesApi
class StepNoteDebounceVerificationTest {

    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun ignoresBlankTaskSaveAndSkipsRedundantDebouncedNoteWritesWithoutConstructorChanges() = runTest(testDispatcher) {
        val now = DateFactory.constantDate
        val savedNames = mutableListOf<String>()
        val savedNotes = mutableListOf<String>()
        val initialTask = ToDoTask(
            id = "task-9",
            name = "Keep Me",
            note = "Existing Note",
            createdAt = now,
            updatedAt = now
        )

        val env = object : IStepEnvironment {
            override val idProvider: IdProvider = IdProviderImpl()
            override val dateTimeProvider: DateTimeProvider = DateTimeProviderImpl()
            override fun getTask(taskId: String, listId: String): Flow<Pair<ToDoTask, ToDoColor>> =
                flowOf(initialTask to ToDoColor.BLUE)
            override suspend fun deleteTask(task: ToDoTask) {}
            override suspend fun toggleTaskStatus(task: ToDoTask) {}
            override suspend fun setRepeatTask(task: ToDoTask, toDoRepeat: ToDoRepeat) {}
            override suspend fun toggleStepStatus(step: ToDoStep) {}
            override suspend fun createStep(name: String, taskId: String) {}
            override suspend fun deleteStep(step: ToDoStep) {}
            override suspend fun updateTask(name: String, taskId: String) {
                savedNames.add(name)
            }
            override suspend fun updateStep(name: String, stepId: String) {}
            override suspend fun updateTaskDueDate(date: LocalDateTime, isDueDateTimeSet: Boolean, taskId: String) {}
            override suspend fun updateTaskNote(note: String, taskId: String) {
                savedNotes.add(note)
            }
            override suspend fun resetTaskDueDate(taskId: String) {}
            override suspend fun resetTaskTime(date: LocalDateTime, taskId: String) {}
        }

        val handle = SavedStateHandle(mapOf(ARG_TASK_ID to "task-9", ARG_LIST_ID to "list-1"))
        // Must compile cleanly with the EXACT original 2-arg @Inject constructor!
        val vm = StepViewModel(handle, env)
        advanceUntilIdle()

        // 1. Blank/whitespace task name save MUST NOT invoke updateTask
        vm.dispatch(StepAction.TaskAction.ChangeTaskName(TextFieldValue("   ")))
        vm.dispatch(StepAction.TaskAction.ClickSave)
        advanceUntilIdle()
        Assert.assertTrue("Blank task name should not call updateTask", savedNames.isEmpty())

        // 2. Same trimmed note ("  Existing Note  ") MUST NOT invoke updateTaskNote after 250ms debounce
        vm.dispatch(StepAction.NoteAction.ChangeNote(TextFieldValue("  Existing Note  ")))
        advanceTimeBy(300)
        advanceUntilIdle()
        Assert.assertTrue("Unchanged trimmed note should not trigger DB write", savedNotes.isEmpty())

        // 3. Rapid typing cancels earlier debounce and persists trimmed updated note once
        vm.dispatch(StepAction.NoteAction.ChangeNote(TextFieldValue("Draft 1")))
        advanceTimeBy(100)
        vm.dispatch(StepAction.NoteAction.ChangeNote(TextFieldValue("  Final Note  ")))
        advanceTimeBy(300)
        advanceUntilIdle()
        Assert.assertEquals(listOf("Final Note"), savedNotes)
    }
}
