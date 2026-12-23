package com.wisnu.kurniawan.composetodolist.features.setting.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.features.dashboard.ui.TaskKeywordMatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class NotificationTemplatesVerificationTest : BaseViewModelTest() {

    @Test
    fun settingMenuExposesNotificationTemplatesEntryAndKeywordMatcherWorks() {
        val items = SettingViewModel().state.value.items
        Assert.assertTrue(
            "Expected >= 3 SettingItems including Notification Templates, got ${items.size}",
            items.size >= 3
        )
        val hasNewEntry = items.any {
            it !is SettingItem.Theme && it !is SettingItem.Language && it !is SettingItem.Logout
        }
        Assert.assertTrue(
            "Expected a new SettingItem subclass for Notification Templates in SettingState.items",
            hasNewEntry
        )
        Assert.assertTrue(TaskKeywordMatcher.matches("Morning Briefing", "brief"))
        Assert.assertFalse(TaskKeywordMatcher.matches("Morning Briefing", "zzz"))
    }
}
