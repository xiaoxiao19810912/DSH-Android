package io.github.jackwener.dsh.core.capability

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * "app_launch(screen=main)" must not pretend to move an app that already lives on a virtual screen,
 * and another conversation must not launch/take an app owned by a different conversation's agent
 * display (the 2026-12-15 斗地主 42c+7f15 incident). These are the pure decisions behind those
 * refusals.
 */
class LaunchPolicyTest {
    private fun row(
        taskId: Int,
        pkg: String,
        displayId: Int,
        standard: Boolean = true,
        top: String = "$pkg.Main",
    ) = TaskRow(taskId, displayId, pkg, top, standard, true)

    @Test fun `finds the owning conversation for an ordinary app on an agent display`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 19), row(2, "com.miui.home", 0))
        val owner = agentTaskOwnerOf("com.qqgame.hlddz", rows, mapOf(18 to "42c", 19 to "7f15"))
        assertEquals("7f15", owner?.sessionId)
        assertEquals(10, owner?.task?.taskId)
    }

    @Test fun `an app on the user's screen has no agent owner`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 0), row(11, "com.other", 18))
        assertNull(agentTaskOwnerOf("com.qqgame.hlddz", rows, mapOf(18 to "42c", 19 to "7f15")))
    }

    @Test fun `other displays are not DSH agent displays`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 2))
        assertNull(agentTaskOwnerOf("com.qqgame.hlddz", rows, mapOf(18 to "42c", 19 to "7f15")))
    }

    @Test fun `non-standard tasks and choosers are ignored`() {
        val rows = listOf(
            row(10, "com.qqgame.hlddz", 19, standard = false),
            row(11, "android", 19, top = "android.app.ResolverActivity"),
            row(12, "com.qqgame.hlddz", 19),
        )
        val owner = agentTaskOwnerOf("com.qqgame.hlddz", rows, mapOf(19 to "7f15"))
        assertEquals(12, owner?.task?.taskId)
        assertNull(agentTaskOwnerOf("com.qqgame.hlddz", listOf(row(10, "com.qqgame.hlddz", 19, standard = false)), mapOf(19 to "7f15")))
    }

    @Test fun `different package on the agent screen does not conflict`() {
        val rows = listOf(row(10, "com.android.settings", 19))
        assertNull(agentTaskOwnerOf("com.qqgame.hlddz", rows, mapOf(19 to "7f15")))
    }

    @Test fun `no agent displays means no conflict`() {
        val rows = listOf(row(10, "com.android.settings", 19))
        assertNull(agentTaskOwnerOf("com.android.settings", rows, emptyMap()))
    }
}
