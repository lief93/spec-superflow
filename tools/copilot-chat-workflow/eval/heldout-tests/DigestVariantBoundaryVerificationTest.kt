package com.wisnu.kurniawan.composetodolist.features.digest.ui

import com.wisnu.kurniawan.composetodolist.features.digest.data.DigestConfigRepository
import com.wisnu.kurniawan.composetodolist.features.digest.data.LegacyDigestChecksumGuard
import com.wisnu.kurniawan.composetodolist.features.digest.data.WorkspaceSessionConfig
import com.wisnu.kurniawan.composetodolist.foundation.variant.VariantAssetConfigLoader
import com.wisnu.kurniawan.composetodolist.foundation.variant.VariantCopyResolver
import org.junit.Assert
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

@RunWith(RobolectricTestRunner::class)
class DigestVariantBoundaryVerificationTest {

    private fun resolveAssetsRoot(): File {
        val candidates = listOf(
            File("src/main/assets"),
            File("app/src/main/assets")
        )
        return candidates.firstOrNull { it.exists() } ?: candidates.first()
    }

    @Test
    fun personalVariantRemainsIntactAndDefault() {
        Assert.assertEquals("personal", WorkspaceSessionConfig.DEFAULT_VARIANT)
        Assert.assertEquals("", LegacyDigestChecksumGuard.sanitize("bad\u0000payload"))
        Assert.assertEquals("valid", LegacyDigestChecksumGuard.sanitize("valid"))
        Assert.assertTrue(PersonalDigestLegacyCaller.verifyLegacyCallCompiles())

        val personalCfg = VariantAssetConfigLoader.loadApiConfig(null, "personal", "digest")
        Assert.assertEquals("retail-personal", personalCfg.headers["X-Tenant-Scope"])
        Assert.assertEquals("eu-west", personalCfg.headers["X-Region"])
        Assert.assertEquals("/v1/personal/digest", personalCfg.endpoints["fetchDigest"])

        val personalTitle = VariantCopyResolver.getString(null, "personal", "digest", "digest_title")
        Assert.assertEquals("Personal Digest", personalTitle)
    }

    @Test
    fun teamVariantConfigCopyAndCatalogAreComplete() {
        val variants = DigestHarnessCatalog.supportedVariants()
        Assert.assertTrue("Expected 'personal' in DigestHarnessCatalog", variants.contains("personal"))
        Assert.assertTrue("Expected 'team' in DigestHarnessCatalog", variants.contains("team"))

        val repo = DigestConfigRepository()
        val personalFromRepo = repo.loadConfigFor("personal", null)
        Assert.assertEquals("retail-personal", personalFromRepo.headers["X-Tenant-Scope"])
        Assert.assertEquals("/v1/personal/digest", personalFromRepo.endpoints["fetchDigest"])

        val teamFromRepo = repo.loadConfigFor("team", null)
        Assert.assertEquals("corp-team", teamFromRepo.headers["X-Tenant-Scope"])
        Assert.assertEquals("us-east", teamFromRepo.headers["X-Region"])
        Assert.assertTrue(
            "Expected '/v2/team/pulse' in team digest endpoints, got ${teamFromRepo.endpoints}",
            teamFromRepo.endpoints.values.any { it == "/v2/team/pulse" }
        )

        val teamCopyFile = File(resolveAssetsRoot(), "copy/team/digest_strings.json")
        Assert.assertTrue("Expected ${teamCopyFile.path} to exist", teamCopyFile.exists())
        val copyRaw = teamCopyFile.readText()
        for (requiredCopy in listOf(
            "Team Pulse",
            "Shared Milestones",
            "Track cross-team deliverables",
            "Blocker Radar",
            "Review escalated dependencies",
            "Sync Team Pulse"
        )) {
            Assert.assertTrue(
                "Expected '$requiredCopy' in copy/team/digest_strings.json",
                copyRaw.contains(requiredCopy)
            )
        }
    }
}
