package com.wisnu.kurniawan.composetodolist.features.setting.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import kotlinx.coroutines.ExperimentalCoroutinesApi
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class ReleaseReadinessVerificationTest : BaseViewModelTest() {

    @Test
    fun settingMenuExposesReleaseReadinessScreenEntry() {
        val items = SettingViewModel().state.value.items
        Assert.assertTrue(
            "Expected >= 3 SettingItems including Release Readiness, got ${items.size}",
            items.size >= 3
        )
        val hasNewEntry = items.any {
            it !is SettingItem.Theme && it !is SettingItem.Language && it !is SettingItem.Logout
        }
        Assert.assertTrue("Expected a new SettingItem subclass for Release Readiness", hasNewEntry)
    }
}
