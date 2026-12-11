package com.wisnu.kurniawan.composetodolist.features.todo.step.ui

import androidx.lifecycle.SavedStateHandle
import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.DateFactory
import com.wisnu.kurniawan.composetodolist.features.todo.step.data.IStepEnvironment
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProviderImpl
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProviderImpl
import com.wisnu.kurniawan.composetodolist.model.ToDoColor
import com.wisnu.kurniawan.composetodolist.model.ToDoRepeat
import com.wisnu.kurniawan.composetodolist.model.ToDoStatus
import com.wisnu.kurniawan.composetodolist.model.ToDoStep
import com.wisnu.kurniawan.composetodolist.model.ToDoTask
import com.wisnu.kurniawan.composetodolist.runtime.navigation.ARG_LIST_ID
import com.wisnu.kurniawan.composetodolist.runtime.navigation.ARG_TASK_ID
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import org.junit.Assert
import org.junit.Test
import java.time.LocalDateTime

@ExperimentalCoroutinesApi
class StepProgressVerificationTest : BaseViewModelTest() {

    private fun buildEnv(taskFlow: Flow<Pair<ToDoTask, ToDoColor>>, toggledIds: MutableList<String>): IStepEnvironment {
        return object : IStepEnvironment {
            override val idProvider: IdProvider = IdProviderImpl()
            override val dateTimeProvider: DateTimeProvider = DateTimeProviderImpl()
            override fun getTask(taskId: String, listId: String): Flow<Pair<ToDoTask, ToDoColor>> = taskFlow
            override suspend fun deleteTask(task: ToDoTask) {}
            override suspend fun toggleTaskStatus(task: ToDoTask) {}
            override suspend fun setRepeatTask(task: ToDoTask, toDoRepeat: ToDoRepeat) {}
            override suspend fun toggleStepStatus(step: ToDoStep) {
                toggledIds.add(step.id)
            }
            override suspend fun createStep(name: String, taskId: String) {}
            override suspend fun deleteStep(step: ToDoStep) {}
            override suspend fun updateTask(name: String, taskId: String) {}
            override suspend fun updateStep(name: String, stepId: String) {}
            override suspend fun updateTaskDueDate(date: LocalDateTime, isDueDateTimeSet: Boolean, taskId: String) {}
            override suspend fun updateTaskNote(note: String, taskId: String) {}
            override suspend fun resetTaskDueDate(taskId: String) {}
            override suspend fun resetTaskTime(date: LocalDateTime, taskId: String) {}
        }
    }

    @Test
    fun stepProgressTextRespectsEmptyPartialAndLateCommentOverrideAllDone() = runTest {
        val now = DateFactory.constantDate
        val flow = MutableStateFlow(
            ToDoTask(id = "t1", name = "Release", steps = emptyList(), createdAt = now, updatedAt = now) to ToDoColor.BLUE
        )
        val toggled = mutableListOf<String>()
        val handle = SavedStateHandle(mapOf(ARG_TASK_ID to "t1", ARG_LIST_ID to "l1"))
        val vm = StepViewModel(handle, buildEnv(flow, toggled))

        // 0 steps -> ""
        Assert.assertEquals("", vm.state.value.stepProgressText)

        // 1 of 3 complete -> "1/3"
        val s1 = ToDoStep(id = "s1", name = "A", status = ToDoStatus.COMPLETE, createdAt = now, updatedAt = now)
        val s2 = ToDoStep(id = "s2", name = "B", status = ToDoStatus.IN_PROGRESS, createdAt = now, updatedAt = now)
        val s3 = ToDoStep(id = "s3", name = "C", status = ToDoStatus.IN_PROGRESS, createdAt = now, updatedAt = now)
        flow.value = ToDoTask(id = "t1", name = "Release", steps = listOf(s1, s2, s3), createdAt = now, updatedAt = now) to ToDoColor.BLUE
        Assert.assertEquals("1/3", vm.state.value.stepProgressText)

        // CompleteAllPending MUST only toggle IN_PROGRESS steps (s2, s3) and skip COMPLETE step (s1)!
        vm.dispatch(StepAction.StepItemAction.CompleteAllPending)
        Assert.assertEquals(listOf("s2", "s3"), toggled)

        // Late Comment #3 override: all complete -> "All 3 done" (NOT "3/3"!)
        val allDoneSteps = listOf(
            s1,
            s2.copy(status = ToDoStatus.COMPLETE),
            s3.copy(status = ToDoStatus.COMPLETE)
        )
        flow.value = ToDoTask(id = "t1", name = "Release", steps = allDoneSteps, createdAt = now, updatedAt = now) to ToDoColor.BLUE
        Assert.assertEquals("All 3 done", vm.state.value.stepProgressText)
    }
}
