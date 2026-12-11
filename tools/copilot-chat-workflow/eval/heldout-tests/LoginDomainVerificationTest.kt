package com.wisnu.kurniawan.composetodolist.features.login.ui

import org.junit.Assert
import org.junit.Test

class LoginDomainVerificationTest {

    @Test
    fun blocksMailinatorCaseInsensitivelyWhileAllowingNormalEmails() {
        Assert.assertFalse(LoginState(email = "temp@mailinator.com").isValidEmail())
        Assert.assertFalse(LoginState(email = "Admin@MAILINATOR.COM").isValidEmail())
        Assert.assertTrue(LoginState(email = "engineer@company.org").isValidEmail())
        Assert.assertFalse(LoginState(email = "invalid-email").isValidEmail())
    }
}
