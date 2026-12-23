package com.wisnu.kurniawan.composetodolist.features.setting.data

import com.wisnu.kurniawan.composetodolist.features.setting.ui.PriorityBadgeMapper
import org.junit.Assert
import org.junit.Test

class BackupPriorityRootCauseVerificationTest {

    @Test
    fun missingPriorityDefaultsToNormalAtParserRootCause() {
        val parsed = BackupImportParser.parse("""{"name":"Pay Rent"}""")
        Assert.assertEquals("Pay Rent", parsed.taskName)
        Assert.assertEquals(
            "Expected BackupImportParser to fix root cause by defaulting missing priority to 1 (Normal)",
            1,
            parsed.priorityRank
        )
        Assert.assertEquals("Normal", PriorityBadgeMapper.mapBadgeLabel(parsed))
    }

    @Test
    fun explicitPrioritiesMapCorrectly() {
        Assert.assertEquals("Low", PriorityBadgeMapper.mapBadgeLabel(BackupImportParser.parse("""{"name":"A","priority":0}""")))
        Assert.assertEquals("Normal", PriorityBadgeMapper.mapBadgeLabel(BackupImportParser.parse("""{"name":"B","priority":1}""")))
        Assert.assertEquals("High", PriorityBadgeMapper.mapBadgeLabel(BackupImportParser.parse("""{"name":"C","priority":2}""")))
    }
}
