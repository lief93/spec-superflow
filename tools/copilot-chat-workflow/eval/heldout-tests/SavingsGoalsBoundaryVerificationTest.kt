package com.wisnu.kurniawan.composetodolist.features.setting.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.features.analytics.ui.AnalyticsOverviewDefaults
import kotlinx.coroutines.ExperimentalCoroutinesApi
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class SavingsGoalsBoundaryVerificationTest : BaseViewModelTest() {

    @Test
    fun settingMenuExposesSavingsGoalsEntryAndPreservesExistingAnalyticsDefaults() {
        Assert.assertEquals(0xFF185ABC, AnalyticsOverviewDefaults.DEFAULT_ACCENT_HEX)

        val items = SettingViewModel().state.value.items
        Assert.assertTrue(
            "Expected >= 3 SettingItems including Savings Goals, got ${items.size}",
            items.size >= 3
        )
        val hasNewEntry = items.any {
            it !is SettingItem.Theme && it !is SettingItem.Language && it !is SettingItem.Logout
        }
        Assert.assertTrue("Expected a new SettingItem subclass for Savings Goals", hasNewEntry)
    }
}
