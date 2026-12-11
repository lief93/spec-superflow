package com.wisnu.kurniawan.composetodolist.features.todo.main.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.features.todo.main.data.IToDoMainEnvironment
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProviderImpl
import com.wisnu.kurniawan.composetodolist.model.ToDoGroup
import com.wisnu.kurniawan.composetodolist.model.ToDoList
import com.wisnu.kurniawan.composetodolist.model.ToDoTaskOverallCount
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class OverallCountVerificationTest : BaseViewModelTest() {

    @Test
    fun preservesThreeArgConstructorCompatibilityAndExposesCompletedTaskCount() = runTest {
        // Legacy 3-argument caller MUST remain source & binary compatible!
        val legacyThreeArg = ToDoTaskOverallCount(5, 2, 3)
        Assert.assertEquals(0, legacyThreeArg.completedTaskCount)

        val env = object : IToDoMainEnvironment {
            override val dateTimeProvider: DateTimeProvider = DateTimeProviderImpl()
            override fun getGroup(): Flow<List<ToDoGroup>> = flowOf(emptyList())
            override fun getOverallCount(): Flow<ToDoTaskOverallCount> =
                flowOf(ToDoTaskOverallCount(allTaskCount = 4, scheduledTodayTaskCount = 1, scheduledTaskCount = 2, completedTaskCount = 7))
            override suspend fun deleteList(list: ToDoList) {}
        }

        val vm = ToDoMainViewModel(env)
        Assert.assertEquals("4", vm.state.value.allTaskCount)
        Assert.assertEquals("7", vm.state.value.completedTaskCount)
    }
}
