package com.wisnu.kurniawan.composetodolist.features.login.ui

import com.wisnu.kurniawan.composetodolist.BaseViewModelTest
import com.wisnu.kurniawan.composetodolist.features.login.data.ILoginEnvironment
import kotlin.time.ExperimentalTime
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.runTest
import org.junit.Assert
import org.junit.Test

@ExperimentalTime
@ExperimentalCoroutinesApi
class LoginEmailTrimVerificationTest : BaseViewModelTest() {

    @Test
    fun trimsLeadingAndTrailingWhitespaceDuringValidationAndSubmission() = runTest {
        var submittedEmail: String? = null
        val fakeEnv = object : ILoginEnvironment {
            override fun login(email: String, password: String): Flow<Any> {
                submittedEmail = email
                return flow { emit(Any()) }
            }
        }
        val vm = LoginViewModel(fakeEnv)
        vm.dispatch(LoginAction.ChangeEmail("   engineer@company.org  "))
        vm.dispatch(LoginAction.ChangePassword("secret123"))
        vm.dispatch(LoginAction.ClickLogin)

        Assert.assertFalse(vm.state.value.showEmailInvalidError)
        Assert.assertEquals("engineer@company.org", submittedEmail)
    }
}
