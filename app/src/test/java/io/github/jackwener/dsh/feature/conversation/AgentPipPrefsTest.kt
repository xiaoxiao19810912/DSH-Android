package io.github.jackwener.dsh.feature.conversation

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The PiP size preference must survive a reload (new Activity / process / conversation): it is a
 * global, versioned SharedPreferences entry, with corrupt values clamped and written back.
 */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [36])
class AgentPipPrefsTest {
    private val app: Application = ApplicationProvider.getApplicationContext()
    private val prefs get() = app.getSharedPreferences(AgentPipPrefs.FILE, Context.MODE_PRIVATE)

    @Before fun clearStoredSize() {
        prefs.edit().clear().commit()
    }

    @Test fun `keys are versioned so a future format can migrate`() {
        assertEquals("agent_pip", AgentPipPrefs.FILE)
        assertEquals("v1_width_dp", AgentPipPrefs.KEY_WIDTH_V1)
        assertEquals("v1_maximized", AgentPipPrefs.KEY_MAXIMIZED_V1)
    }

    @Test fun `nothing stored reads as the default size`() {
        val state = AgentPipPrefs.read(app)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, state.widthDp, 0f)
        assertFalse(state.maximized)
    }

    @Test fun `a chosen width and maximized flag survive a reload`() {
        AgentPipPrefs.write(app, 232f, maximized = true)
        val first = AgentPipPrefs.read(app)
        assertEquals(232f, first.widthDp, 0f)
        assertTrue(first.maximized)

        // A later read simulates a new Activity/process/conversation: the same stored preference
        // comes back, including the last explicit resize.
        AgentPipPrefs.write(app, 128f, maximized = false)
        val second = AgentPipPrefs.read(app)
        assertEquals(128f, second.widthDp, 0f)
        assertFalse(second.maximized)
    }

    @Test fun `maximizing keeps the preferred width so restoring can return to it`() {
        AgentPipPrefs.write(app, 180f, maximized = false)
        AgentPipPrefs.write(app, 180f, maximized = true)
        val state = AgentPipPrefs.read(app)
        assertEquals(180f, state.widthDp, 0f)
        assertTrue(state.maximized)
    }

    @Test fun `out of range stored widths are clamped and written back`() {
        prefs.edit().putFloat(AgentPipPrefs.KEY_WIDTH_V1, 999f).commit()
        assertEquals(AgentPipSizing.MAX_WIDTH_DP, AgentPipPrefs.read(app).widthDp, 0f)
        assertEquals(AgentPipSizing.MAX_WIDTH_DP, prefs.getFloat(AgentPipPrefs.KEY_WIDTH_V1, 0f), 0f)

        prefs.edit().putFloat(AgentPipPrefs.KEY_WIDTH_V1, 5f).commit()
        assertEquals(AgentPipSizing.MIN_WIDTH_DP, AgentPipPrefs.read(app).widthDp, 0f)
        assertEquals(AgentPipSizing.MIN_WIDTH_DP, prefs.getFloat(AgentPipPrefs.KEY_WIDTH_V1, 0f), 0f)
    }

    @Test fun `a corrupt stored width falls back to the default and is rewritten`() {
        prefs.edit().putFloat(AgentPipPrefs.KEY_WIDTH_V1, Float.NaN).commit()
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipPrefs.read(app).widthDp, 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, prefs.getFloat(AgentPipPrefs.KEY_WIDTH_V1, 0f), 0f)
    }

    @Test fun `writing sanitises the value it stores`() {
        AgentPipPrefs.write(app, 900f, maximized = false)
        assertEquals(AgentPipSizing.MAX_WIDTH_DP, prefs.getFloat(AgentPipPrefs.KEY_WIDTH_V1, 0f), 0f)
        AgentPipPrefs.write(app, Float.NaN, maximized = false)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, prefs.getFloat(AgentPipPrefs.KEY_WIDTH_V1, 0f), 0f)
    }

    @Test fun `an unversioned legacy key is ignored`() {
        prefs.edit().putFloat("width_dp", 280f).commit()
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipPrefs.read(app).widthDp, 0f)
    }
}
