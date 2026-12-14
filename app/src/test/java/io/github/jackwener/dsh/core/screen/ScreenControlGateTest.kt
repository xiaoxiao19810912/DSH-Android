package io.github.jackwener.dsh.core.screen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure state-machine tests for the model/user control hand-off (no Android, no screen). */
class ScreenControlGateTest {

    @Test fun `auto mode allows writes and does not invent a control lock`() {
        val g = ManualGate()
        assertNull(g.beginWrite())
        assertEquals(1, g.writes)
        g.endWrite()
        assertEquals(0, g.writes)
        assertEquals(ScreenControl.Mode.Auto, g.mode)
    }

    @Test fun `a control request waits for the in-flight write and blocks new writes`() {
        val g = ManualGate()
        assertNull(g.beginWrite())
        assertTrue(g.beginRequest())
        assertEquals(ScreenControl.Mode.Requesting, g.mode)
        assertEquals(ScreenControl.Block.ControlRequested, g.beginWrite())
        assertFalse(g.enterManual()) // the old screen write is still running
        g.endWrite()
        assertTrue(g.enterManual())
        assertEquals(ScreenControl.Mode.Manual, g.mode)
        assertEquals(ScreenControl.Block.UserInControl, g.beginWrite())
    }

    @Test fun `continue releases the lock and version changes on every transition`() {
        val g = ManualGate()
        val auto = g.snapshot()
        assertTrue(g.beginRequest())
        assertTrue(g.snapshot().version > auto.version)
        assertTrue(g.enterManual())
        val manual = g.snapshot()
        g.finish()
        assertEquals(ScreenControl.Mode.Auto, g.mode)
        assertTrue(g.snapshot().version > manual.version)
        assertNull(g.beginWrite())
    }

    @Test fun `a second request or a request after control is refused`() {
        val g = ManualGate()
        assertTrue(g.beginRequest())
        assertFalse(g.beginRequest())
        assertTrue(g.enterManual())
        assertFalse(g.beginRequest())
        assertFalse(g.enterManual())
    }

    @Test fun `finish from requesting never reaches manual`() {
        val g = ManualGate()
        assertTrue(g.beginRequest())
        g.finish()
        assertFalse(g.enterManual())
        assertEquals(ScreenControl.Mode.Auto, g.mode)
    }
}
