package com.wisnu.kurniawan.composetodolist.features.setting.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.foundation.datasource.sync.SyncDiagnosticBus
import com.wisnu.kurniawan.composetodolist.foundation.datasource.sync.SyncDiagnosticEvent
import kotlinx.coroutines.ExperimentalCoroutinesApi
import org.junit.Assert
import org.junit.Test

@ExperimentalCoroutinesApi
class SyncHealthVerificationTest : BaseViewModelTest() {

    @Test
    fun settingMenuExposesSyncHealthEntryAndBusRespondsToDiagnosticRequest() {
        val items = SettingViewModel().state.value.items
        Assert.assertTrue(
            "Expected >= 3 SettingItems including Sync Health, got ${items.size}",
            items.size >= 3
        )
        val hasNewEntry = items.any {
            it !is SettingItem.Theme && it !is SettingItem.Language && it !is SettingItem.Logout
        }
        Assert.assertTrue("Expected a new SettingItem subclass for Sync Health", hasNewEntry)

        SyncDiagnosticBus.registerDefaultResponder()
        SyncDiagnosticBus.emit(SyncDiagnosticEvent(topic = SyncDiagnosticBus.TOPIC_REQUEST_DIAGNOSTIC))
        val replay = SyncDiagnosticBus.events.replayCache
        Assert.assertTrue(
            "Expected SyncDiagnosticBus to emit healthy diagnostic response",
            replay.any { it.topic == SyncDiagnosticBus.TOPIC_DIAGNOSTIC_RECEIVED && it.statusLabel.contains("Healthy") }
        )
    }
}
