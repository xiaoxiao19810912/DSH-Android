package io.github.jackwener.dsh.core.capability

import android.view.Display
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Pure decision tests for Mika's "take the app the user is looking at" hand-off.
 * Shell/display calls stay in AgentScreen; what matters here is that only the app that is
 * actually in front on the main screen can be adopted, never home, DSH, system UI, a chooser,
 * or an older app task hidden below the launcher.
 */
class UserAppHandoffTest {
    private fun row(
        taskId: Int,
        pkg: String,
        displayId: Int = Display.DEFAULT_DISPLAY,
        activity: String = "$pkg.Main",
        standard: Boolean = true,
    ) = TaskRow(taskId, displayId, pkg, activity, standard, true)

    @Test fun `ordinary app in front is the user app`() {
        val rows = listOf(row(10, "com.example.notes"), row(9, "com.example.chat"))
        assertEquals("com.example.notes", TaskRow.topUserTask(rows, setOf("io.github.jackwener.dsh"))?.packageName)
    }

    @Test fun `home, DSH and system UI are not user apps`() {
        assertNull(TaskRow.topUserTask(listOf(row(1, "com.example.launcher", standard = false)), emptySet()))
        assertNull(TaskRow.topUserTask(listOf(row(1, "io.github.jackwener.dsh")), setOf("io.github.jackwener.dsh")))
        assertNull(TaskRow.topUserTask(listOf(row(1, "com.android.systemui")), setOf("com.android.systemui")))
        assertNull(TaskRow.topUserTask(listOf(row(1, "android", activity = "android.app.ResolverActivity")), emptySet()))
    }

    @Test fun `an app under the launcher is not in front`() {
        val rows = listOf(row(3, "com.example.launcher", standard = false), row(2, "com.example.notes"))
        assertNull(TaskRow.topUserTask(rows, emptySet()))
    }

    @Test fun `chooser on top is not adopted`() {
        val rows = listOf(row(4, "android", activity = "com.example.ResolverActivity"))
        assertNull(TaskRow.topUserTask(rows, emptySet()))
    }

    @Test fun `an app task on another display is never the main-screen user app`() {
        val rows = listOf(row(5, "com.example.notes", displayId = 7), row(4, "com.example.chat"))
        assertEquals("com.example.chat", TaskRow.topUserTask(rows, emptySet())?.packageName)
        assertNull(TaskRow.topUserTask(listOf(row(5, "com.example.notes", displayId = 7)), emptySet()))
    }
}
