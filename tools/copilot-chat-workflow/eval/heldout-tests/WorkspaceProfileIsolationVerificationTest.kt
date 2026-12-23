package com.wisnu.kurniawan.composetodolist.features.setting.data

import org.junit.Assert
import org.junit.Test

class WorkspaceProfileIsolationVerificationTest {

    @Test
    fun personalDefaultRemainsIsolatedAndTeamProfileProvidesQuotaBanner() {
        Assert.assertEquals("PERSONAL", WorkspaceProfileConfig.DEFAULT_PROFILE)

        val personal = ProfileRegistry.overviewFor("PERSONAL")
        Assert.assertEquals("PERSONAL", personal.profileId)
        Assert.assertEquals("Personal Workspace", personal.title)
        Assert.assertEquals(listOf("My Tasks", "Daily Focus"), personal.summaryCards)
        Assert.assertNull(personal.memberQuotaBanner)

        val team = ProfileRegistry.overviewFor("TEAM")
        Assert.assertEquals("TEAM", team.profileId)
        Assert.assertTrue("Expected TEAM overview summaryCards to be non-empty", team.summaryCards.isNotEmpty())
        Assert.assertFalse(
            "Expected TEAM overview to include a non-blank memberQuotaBanner",
            team.memberQuotaBanner.isNullOrBlank()
        )
    }
}
