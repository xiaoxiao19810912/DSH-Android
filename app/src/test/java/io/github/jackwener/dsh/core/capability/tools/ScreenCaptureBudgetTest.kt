package io.github.jackwener.dsh.core.capability.tools

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/** Per-turn screenshot cap + identical-image suppression (2026-12-15 game screenshot flood). */
class ScreenCaptureBudgetTest {
    @Test fun `three different images in one turn are sent, the fourth is refused`() {
        val b = ScreenCaptureBudget(3)
        assertEquals(CaptureDecision.Send, b.decide(100L, "a"))
        assertEquals(CaptureDecision.Send, b.decide(100L, "b"))
        assertEquals(CaptureDecision.Send, b.decide(100L, "c"))
        assertEquals(CaptureDecision.LimitReached, b.decide(100L, "d"))
    }

    @Test fun `an identical image inside the same turn is not sent and does not use budget`() {
        val b = ScreenCaptureBudget(3)
        assertEquals(CaptureDecision.Send, b.decide(100L, "a"))
        assertEquals(CaptureDecision.Duplicate, b.decide(100L, "a"))
        assertEquals(CaptureDecision.Duplicate, b.decide(100L, "a"))
        // Only one image was actually sent, so two more different ones still fit.
        assertEquals(CaptureDecision.Send, b.decide(100L, "b"))
        assertEquals(CaptureDecision.Send, b.decide(100L, "c"))
        assertEquals(CaptureDecision.LimitReached, b.decide(100L, "d"))
    }

    @Test fun `a new turn resets the budget and the duplicate memory`() {
        val b = ScreenCaptureBudget(2)
        assertEquals(CaptureDecision.Send, b.decide(100L, "a"))
        assertEquals(CaptureDecision.Send, b.decide(100L, "b"))
        assertEquals(CaptureDecision.LimitReached, b.decide(100L, "c"))
        // The same image is sent again in a new turn (the earlier context may be gone).
        assertEquals(CaptureDecision.Send, b.decide(200L, "a"))
        assertEquals(CaptureDecision.Send, b.decide(200L, "b"))
        assertEquals(CaptureDecision.LimitReached, b.decide(200L, "c"))
    }

    @Test fun `a call without a turn key behaves as one continuous turn`() {
        val b = ScreenCaptureBudget(2)
        assertEquals(CaptureDecision.Send, b.decide(null, "a"))
        assertEquals(CaptureDecision.Send, b.decide(null, "b"))
        assertEquals(CaptureDecision.LimitReached, b.decide(null, "c"))
    }

    @Test fun `capture hash changes with image bytes and is stable for the same bytes`() {
        val x = captureHash(byteArrayOf(1, 2, 3))
        assertEquals(x, captureHash(byteArrayOf(1, 2, 3)))
        assertNotEquals(x, captureHash(byteArrayOf(1, 2, 4)))
        assertEquals(64, x.length)
    }
}
