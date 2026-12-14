package io.github.jackwener.dsh.core.capability

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * "app_launch(screen=main)" must not pretend to move an app that already lives on a virtual
 * screen: Android would just resume that task on the agent display. These are the pure decisions
 * behind the clear `app_on_agent_screen` refusal (2026-12-15 斗地主 first-fullscreen incident).
 */
class LaunchPolicyTest {
    private fun row(
        taskId: Int,
        pkg: String,
        displayId: Int,
        standard: Boolean = true,
        top: String = "$pkg.Main",
    ) = TaskRow(taskId, displayId, pkg, top, standard, true)

    @Test fun `finds an ordinary app on an agent display`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 19), row(2, "com.miui.home", 0))
        assertEquals(10, agentTaskOn("com.qqgame.hlddz", rows, setOf(18, 19))?.taskId)
    }

    @Test fun `an app on the user's screen is not an agent task`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 0), row(11, "com.other", 18))
        assertNull(agentTaskOn("com.qqgame.hlddz", rows, setOf(18, 19)))
    }

    @Test fun `other displays are not DSH agent displays`() {
        val rows = listOf(row(10, "com.qqgame.hlddz", 2))
        assertNull(agentTaskOn("com.qqgame.hlddz", rows, setOf(18, 19)))
    }

    @Test fun `non-standard tasks and choosers are ignored`() {
        val rows = listOf(
            row(10, "com.qqgame.hlddz", 19, standard = false),
            row(11, "android", 19, top = "android.app.ResolverActivity"),
            row(12, "com.qqgame.hlddz", 19),
        )
        assertEquals(12, agentTaskOn("com.qqgame.hlddz", rows, setOf(19))?.taskId)
        assertNull(agentTaskOn("com.qqgame.hlddz", listOf(row(10, "com.qqgame.hlddz", 19, standard = false)), setOf(19)))
    }

    @Test fun `different package on the agent screen does not conflict`() {
        val rows = listOf(row(10, "com.android.settings", 19))
        assertNull(agentTaskOn("com.qqgame.hlddz", rows, setOf(19)))
    }
}
