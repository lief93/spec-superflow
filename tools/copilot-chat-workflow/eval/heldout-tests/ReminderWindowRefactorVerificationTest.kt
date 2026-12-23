package com.wisnu.kurniawan.composetodolist.features.todo.taskreminder.data

import org.junit.Assert
import org.junit.Test

class ReminderWindowRefactorVerificationTest {

    @Test
    fun preservesAllLeadMinuteBoundariesAndCollapsesPassThroughState() {
        val facade = ReminderWindowFacade()
        Assert.assertEquals(15, facade.computeLeadMinutes(isUrgent = true, isRecurring = true, customLeadMinutes = null))
        Assert.assertEquals(10, facade.computeLeadMinutes(isUrgent = true, isRecurring = false, customLeadMinutes = null))
        Assert.assertEquals(30, facade.computeLeadMinutes(isUrgent = false, isRecurring = true, customLeadMinutes = null))
        Assert.assertEquals(60, facade.computeLeadMinutes(isUrgent = false, isRecurring = false, customLeadMinutes = null))
        Assert.assertEquals(0, facade.computeLeadMinutes(isUrgent = false, isRecurring = false, customLeadMinutes = 0))
        Assert.assertEquals(45, facade.computeLeadMinutes(isUrgent = true, isRecurring = false, customLeadMinutes = 45))
        Assert.assertEquals(1440, facade.computeLeadMinutes(isUrgent = false, isRecurring = false, customLeadMinutes = 2000))
        Assert.assertEquals(10, facade.computeLeadMinutes(isUrgent = true, isRecurring = false, customLeadMinutes = -5))

        val declaredFields = ReminderWindowFacade::class.java.declaredFields
        val hasBridgeField = declaredFields.any { it.type.simpleName == "ReminderWindowBridge" }
        Assert.assertFalse("Expected ReminderWindowFacade to stop delegating through ReminderWindowBridge", hasBridgeField)

        val hasMutableFlag = declaredFields.any { it.name.contains("lastRecurringFlag") || it.name.contains("lastUrgentFlag") }
        Assert.assertFalse("Expected duplicated mutable flags to be removed from ReminderWindowFacade", hasMutableFlag)
    }
}
