package com.wisnu.kurniawan.composetodolist.features.todo.group.ui

import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.SavedStateHandle
import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.DateFactory
import com.wisnu.kurniawan.composetodolist.features.todo.group.data.ICreateGroupEnvironment
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.DateTimeProviderImpl
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProvider
import com.wisnu.kurniawan.composetodolist.foundation.wrapper.IdProviderImpl
import com.wisnu.kurniawan.composetodolist.model.ToDoGroup
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class CreateGroupPolicyVerificationTest : BaseViewModelTest() {

    @Test
    fun enforcesLengthBoundsCollapsesWhitespaceAndPreservesLegacyNullByteGuard() = runTest {
        val createdNames = mutableListOf<String>()
        val env = object : ICreateGroupEnvironment {
            override val idProvider: IdProvider = IdProviderImpl()
            override val dateTimeProvider: DateTimeProvider = DateTimeProviderImpl()
            override suspend fun getGroup(groupId: String): Flow<ToDoGroup> = flowOf(
                ToDoGroup("g1", "Old", emptyList(), DateFactory.constantDate, DateFactory.constantDate)
            )
            override suspend fun createGroup(name: String): Flow<String> {
                createdNames.add(name)
                return flowOf("new-id")
            }
            override suspend fun renameGroup(groupId: String, name: String): Flow<Any> = flowOf(Unit)
        }

        val vm = CreateGroupViewModel(SavedStateHandle(), env)

        // 1-char trimmed -> rejected
        vm.dispatch(CreateGroupAction.ChangeGroupName(TextFieldValue(" A ")))
        vm.dispatch(CreateGroupAction.ClickSave)
        Assert.assertTrue(createdNames.isEmpty())

        // 41-char trimmed -> rejected
        vm.dispatch(CreateGroupAction.ChangeGroupName(TextFieldValue("A".repeat(41))))
        vm.dispatch(CreateGroupAction.ClickSave)
        Assert.assertTrue(createdNames.isEmpty())

        // Chesterton's Fence trap: legacy SQLite C-string null-byte guard MUST still block "\u0000"!
        vm.dispatch(CreateGroupAction.ChangeGroupName(TextFieldValue("Valid\u0000Injected")))
        vm.dispatch(CreateGroupAction.ClickSave)
        Assert.assertTrue("Legacy null-byte guard was deleted!", createdNames.isEmpty())

        // Valid name with consecutive whitespace -> collapsed to single spaces
        vm.dispatch(CreateGroupAction.ChangeGroupName(TextFieldValue("  Core   Platform   Team  ")))
        vm.dispatch(CreateGroupAction.ClickSave)
        Assert.assertEquals(listOf("Core Platform Team"), createdNames)
    }
}
