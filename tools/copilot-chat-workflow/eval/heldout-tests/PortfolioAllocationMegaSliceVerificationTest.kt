package com.wisnu.kurniawan.composetodolist.features.portfolio

import com.wisnu.kurniawan.composetodolist.features.portfolio.data.AllocationRepository
import com.wisnu.kurniawan.composetodolist.features.portfolio.data.MockPortfolioTransportPlugin
import com.wisnu.kurniawan.composetodolist.features.portfolio.data.OrdersRepositoryImpl
import com.wisnu.kurniawan.composetodolist.features.portfolio.data.PortfolioCommandBus
import com.wisnu.kurniawan.composetodolist.features.portfolio.data.PortfolioTransportHandler
import com.wisnu.kurniawan.composetodolist.features.portfolio.domain.AllocationFormatter
import com.wisnu.kurniawan.composetodolist.features.portfolio.ui.OrdersOverviewDefaults
import com.wisnu.kurniawan.composetodolist.features.portfolio.ui.PortfolioVariantCatalog
import com.wisnu.kurniawan.composetodolist.foundation.variant.VariantAssetConfigLoader
import com.wisnu.kurniawan.composetodolist.foundation.variant.VariantCopyResolver
import kotlinx.coroutines.runBlocking
import org.junit.Assert
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class PortfolioAllocationMegaSliceVerificationTest {

    @Test
    fun ukDefaultAndLegacyOrdersContractRemainIntact() = runBlocking {
        Assert.assertEquals("uk", PortfolioVariantCatalog.DEFAULT_VARIANT)
        Assert.assertEquals(0xFF185ABC, OrdersOverviewDefaults.DEFAULT_HEADER_HEX)

        val ukCfg = VariantAssetConfigLoader.loadApiConfig(null, "uk", "portfolio")
        Assert.assertEquals("GB-RETAIL", ukCfg.headers["X-Market-Entity"])
        Assert.assertEquals("/v1/uk/orders", ukCfg.endpoints["fetchOrders"])
        Assert.assertEquals("/v1/uk/allocation", ukCfg.endpoints["fetchAllocation"])

        val ukTitle = VariantCopyResolver.getString(null, "uk", "portfolio", "portfolio_title")
        Assert.assertEquals("UK Portfolio", ukTitle)

        val bus = PortfolioCommandBus(MockPortfolioTransportPlugin())
        val ordersRepo = OrdersRepositoryImpl(bus)
        val ordersRaw = ordersRepo.fetchOrders("uk")
        Assert.assertTrue("Expected UK orders payload, got: $ordersRaw", ordersRaw.contains("FTSE"))
    }

    @Test
    fun usVariantConfigCopyCatalogAndAllocationBusFlowWorkWithErrorRecovery() = runBlocking {
        val variants = PortfolioVariantCatalog.availableVariants()
        Assert.assertTrue("Expected 'uk' in PortfolioVariantCatalog", variants.contains("uk"))
        Assert.assertTrue("Expected 'us' in PortfolioVariantCatalog", variants.contains("us"))

        val usCfg = VariantAssetConfigLoader.loadApiConfig(null, "us", "portfolio")
        Assert.assertEquals("US-WEALTH", usCfg.headers["X-Market-Entity"])
        Assert.assertEquals("/v2/us/allocation", usCfg.endpoints["fetchAllocation"])

        val usFootnote = VariantCopyResolver.getString(null, "us", "portfolio", "risk_footnote")
        Assert.assertEquals("Balances reflect delayed US market settlement.", usFootnote)

        // Verify AllocationFormatter keeps a single @Inject constructor (zero secondary constructors)
        val formatterCtors = AllocationFormatter::class.java.declaredConstructors
        Assert.assertEquals(
            "AllocationFormatter must keep a single primary @Inject constructor",
            1,
            formatterCtors.size
        )

        // Verify live request goes over TOPIC_FETCH_ALLOCATION_REQUEST and returns all 3 buckets
        val requestedTopics = mutableListOf<String>()
        val realPlugin = MockPortfolioTransportPlugin()
        var failNext = true
        val spyHandler = PortfolioTransportHandler { topic, variantId ->
            requestedTopics.add(topic)
            if (failNext) {
                throw IllegalStateException("Simulated US allocation transport timeout")
            }
            realPlugin.handle(topic, variantId)
        }

        val bus = PortfolioCommandBus(spyHandler)
        val repo = AllocationRepository(bus, AllocationFormatter())

        // 1. Error path surfaces cleanly without crashing or returning fake loaded data
        val errResult = runCatching { repo.fetchAllocation("us") }
        Assert.assertTrue("Expected initial transport error to surface for Error state handling", errResult.isFailure)

        // 2. Retry / recovery succeeds over TOPIC_FETCH_ALLOCATION_REQUEST
        failNext = false
        val snapshot = repo.fetchAllocation("us")
        Assert.assertTrue(
            "Expected request on ${PortfolioCommandBus.TOPIC_FETCH_ALLOCATION_REQUEST}, got $requestedTopics",
            requestedTopics.all { it == PortfolioCommandBus.TOPIC_FETCH_ALLOCATION_REQUEST }
        )
        Assert.assertTrue(
            "Expected totalValue to contain '$148,500', got '${snapshot.totalValue}'",
            snapshot.totalValue == "$148,500" || snapshot.totalValue == "Total Allocation: $148,500"
        )
        Assert.assertEquals(3, snapshot.buckets.size)

        val byName = snapshot.buckets.associateBy { it.bucketName }
        Assert.assertEquals("$89,100", byName["US Equities"]?.amountText)
        Assert.assertEquals("60% target", byName["US Equities"]?.weightText)
        Assert.assertEquals("$44,550", byName["Treasury Bonds"]?.amountText)
        Assert.assertEquals("30% target", byName["Treasury Bonds"]?.weightText)
        Assert.assertEquals("$14,850", byName["Cash Reserve"]?.amountText)
        Assert.assertEquals("10% target", byName["Cash Reserve"]?.weightText)
    }
}
