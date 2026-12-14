package io.github.jackwener.dsh.feature.conversation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The virtual-screen PiP's size/position rules: width drives the window, height follows the live
 * frame aspect, the fit keeps the card inside the conversation area, and resizing clamps back into
 * range so controls never clip.
 */
class AgentPipSizingTest {
    private val eps = 0.01f

    private fun assertNear(expected: Float, actual: Float, message: String = "") =
        assertEquals(message, expected, actual, eps)

    // region aspect / width sanitising

    @Test fun `frame aspect drives the preview height and falls back to portrait`() {
        assertNear(1080f / 2340f, AgentPipSizing.aspectOf(1080, 2340))
        assertNear(2400f / 1080f, AgentPipSizing.aspectOf(2400, 1080))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.aspectOf(0, 0))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.aspectOf(1080, 0))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.aspectOf(-1, 100))
    }

    @Test fun `absurd aspects are clamped and invalid ones fall back`() {
        assertNear(AgentPipSizing.MIN_ASPECT, AgentPipSizing.clampAspect(0.01f))
        assertNear(AgentPipSizing.MAX_ASPECT, AgentPipSizing.clampAspect(50f))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.clampAspect(Float.NaN))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.clampAspect(0f))
        assertNear(AgentPipSizing.DEFAULT_ASPECT, AgentPipSizing.clampAspect(-1f))
        assertNear(1f, AgentPipSizing.clampAspect(1f))
    }

    @Test fun `width is sanitised to the supported range`() {
        assertEquals(156f, AgentPipSizing.sanitizeWidth(156f), 0f)
        assertEquals(104f, AgentPipSizing.sanitizeWidth(20f), 0f)
        assertEquals(300f, AgentPipSizing.sanitizeWidth(900f), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.sanitizeWidth(Float.NaN), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.sanitizeWidth(Float.POSITIVE_INFINITY), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.sanitizeWidth(Float.NEGATIVE_INFINITY), 0f)
    }

    // endregion

    // region chrome

    @Test fun `chrome uses estimates until the real rows are measured`() {
        assertNear(104f, AgentPipSizing.chromeHeight(0f, 0f, 0f, 0f, manual = false))
        assertNear(200f, AgentPipSizing.chromeHeight(0f, 0f, 0f, 0f, manual = true))
        // measured heights win
        assertNear(40f + 44f + 24f + 110f, AgentPipSizing.chromeHeight(40f, 44f, 24f, 110f, manual = true))
        // the manual block never counts while the agent operates
        assertNear(108f, AgentPipSizing.chromeHeight(40f, 44f, 24f, 110f, manual = false))
        // a measured manual block of zero falls back to the estimate instead of collapsing the fit
        assertNear(104f + AgentPipSizing.MANUAL_EXTRA_HEIGHT_DP, AgentPipSizing.chromeHeight(40f, 40f, 24f, 0f, manual = true))
    }

    // endregion

    // region fit

    @Test fun `portrait phone fits by height and keeps the edge margin`() {
        // ~370 x 573 dp conversation area, portrait frame, no manual block.
        val max = AgentPipSizing.maxWidth(aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f)
        assertNear((573f - 104f) * 0.46f, max)
        assertTrue("must not exceed the usable width", max <= 370f - 2f * AgentPipSizing.EDGE_MARGIN_DP)
        assertTrue("must not exceed the max width", max <= AgentPipSizing.MAX_WIDTH_DP)
    }

    @Test fun `expanded window is the largest card that still fits, never past the parent`() {
        val aspect = 0.46f
        val chrome = 104f
        for ((w, h) in listOf(370f to 573f, 320f to 480f, 411f to 680f, 360f to 640f, 800f to 1000f)) {
            val size = AgentPipSizing.layout(300f, maximized = true, aspect = aspect, availableWidthDp = w, availableHeightDp = h, chromeDp = chrome)
            assertTrue("width $w×$h: $size", size.widthDp <= w - 2f * AgentPipSizing.EDGE_MARGIN_DP + eps)
            assertTrue("width cap $w×$h: $size", size.widthDp <= AgentPipSizing.MAX_WIDTH_DP + eps)
            assertTrue("height $w×$h: $size", size.previewHeightDp + chrome <= h + eps)
            assertNear(size.widthDp / aspect, size.previewHeightDp)
            assertNear(size.maxWidthDp, size.widthDp)
        }
    }

    @Test fun `a preferred width larger than this screen is fitted without mutating the preference`() {
        val size = AgentPipSizing.layout(300f, maximized = false, aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f)
        assertNear((573f - 104f) * 0.46f, size.widthDp)
        assertTrue(size.widthDp < 300f)
    }

    @Test fun `a small preferred width is kept when it fits`() {
        val size = AgentPipSizing.layout(120f, maximized = false, aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f)
        assertNear(120f, size.widthDp)
    }

    @Test fun `manual mode reserves room for the input block`() {
        val auto = AgentPipSizing.layout(300f, maximized = true, aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f)
        val manual = AgentPipSizing.layout(300f, maximized = true, aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 200f)
        assertTrue("manual max must be smaller: ${manual.widthDp} vs ${auto.widthDp}", manual.widthDp < auto.widthDp)
        assertTrue("manual window must still fit", manual.previewHeightDp + 200f <= 573f + eps)
        assertNear((573f - 200f) * 0.46f, manual.widthDp)
    }

    @Test fun `default width still fits with the manual block on a portrait phone`() {
        val size = AgentPipSizing.layout(AgentPipSizing.DEFAULT_WIDTH_DP, maximized = false, aspect = 0.46f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 200f)
        assertNear(AgentPipSizing.DEFAULT_WIDTH_DP, size.widthDp)
        assertNear(AgentPipSizing.DEFAULT_WIDTH_DP / 0.46f, size.previewHeightDp)
        assertTrue(size.previewHeightDp + 200f <= 573f + eps)
    }

    @Test fun `action labels are kept only while the measured labels fit`() {
        // Chinese 输入 / 返回 are ~24 dp each: 106 + 24 + 24 = 154 dp, so the default 156 dp keeps
        // labels and one dp narrower goes icon-only.
        assertTrue(AgentPipSizing.actionsFitLabelled(156f, 24f, 24f))
        assertTrue(AgentPipSizing.actionsFitLabelled(154f, 24f, 24f))
        assertFalse(AgentPipSizing.actionsFitLabelled(153f, 24f, 24f))
        // Russian "Ввести" / "Назад" are wider: the default width goes icon-only, a wide window keeps them.
        assertFalse(AgentPipSizing.actionsFitLabelled(156f, 39f, 32f))
        assertTrue(AgentPipSizing.actionsFitLabelled(177f, 39f, 32f))
        // Large font scales switch earlier instead of clipping.
        assertFalse(AgentPipSizing.actionsFitLabelled(160f, 36f, 36f))
        assertTrue(AgentPipSizing.actionsFitLabelled(178f, 36f, 36f))
        // Degenerate measurements never require negative room.
        assertTrue(AgentPipSizing.actionsFitLabelled(106f, -10f, -10f))
    }

    @Test fun `narrow parent shrinks the card to its width instead of overflowing`() {
        val size = AgentPipSizing.layout(300f, maximized = true, aspect = 0.46f, availableWidthDp = 100f, availableHeightDp = 500f, chromeDp = 104f)
        assertNear(100f - 2f * AgentPipSizing.EDGE_MARGIN_DP, size.widthDp)
        assertNear(size.widthDp / 0.46f, size.previewHeightDp)
        assertTrue(size.previewHeightDp + 104f <= 500f + eps)
    }

    @Test fun `very short parent keeps a usable minimum window rather than an unclickable strip`() {
        // Landscape conversation area (~800 x 180 dp): a portrait frame cannot fit at any usable
        // width, so the card floors at the minimum usable width and controls stay reachable.
        val size = AgentPipSizing.layout(300f, maximized = true, aspect = 0.46f, availableWidthDp = 800f, availableHeightDp = 180f, chromeDp = 104f)
        assertNear(AgentPipSizing.MIN_WIDTH_DP, size.widthDp)
        assertTrue(size.widthDp <= 800f - 2f * AgentPipSizing.EDGE_MARGIN_DP)
        assertTrue("documented degradation: taller than the short parent", size.previewHeightDp + 104f > 180f)
    }

    @Test fun `landscape frame uses its own aspect and can be wider`() {
        // A 2400 x 1080 frame has aspect 2.22: the same width needs far less height.
        val landscape = AgentPipSizing.layout(300f, maximized = false, aspect = 2400f / 1080f, availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f)
        assertNear(300f, landscape.widthDp)
        assertNear(300f / (2400f / 1080f), landscape.previewHeightDp)
        assertTrue(landscape.previewHeightDp + 104f <= 573f + eps)
    }

    @Test fun `edge margin is configurable`() {
        val tight = AgentPipSizing.maxWidth(0.46f, 400f, 1200f, 104f, edgeMarginDp = 0f)
        val roomy = AgentPipSizing.maxWidth(0.46f, 400f, 1200f, 104f, edgeMarginDp = 60f)
        assertNear(300f, tight)
        assertNear(280f, roomy)
    }

    // endregion

    // region expand / restore

    @Test fun `restoring from maximized returns to the preferred width`() {
        assertEquals(180f, AgentPipSizing.restoredWidth(180f, currentMaxWidthDp = 215f), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.restoredWidth(215f, currentMaxWidthDp = 215f), 0f)
        // preference was larger than this screen allows -> restoring means "back to default"
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.restoredWidth(300f, currentMaxWidthDp = 216f), 0f)
        assertEquals(AgentPipSizing.MIN_WIDTH_DP, AgentPipSizing.restoredWidth(50f, currentMaxWidthDp = 216f), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.restoredWidth(Float.NaN, currentMaxWidthDp = 216f), 0f)
    }

    @Test fun `a width at the current fit maximum counts as maximized`() {
        assertTrue(AgentPipSizing.atMaxWidth(215f, 215f))
        assertTrue(AgentPipSizing.atMaxWidth(215.4f, 215f))
        assertTrue(AgentPipSizing.atMaxWidth(300f, 215f))
        assertFalse(AgentPipSizing.atMaxWidth(214f, 215f))
        assertFalse(AgentPipSizing.atMaxWidth(Float.NaN, 215f))
        assertFalse(AgentPipSizing.atMaxWidth(156f, 215f))
    }

    // endregion

    // region resize grip

    @Test fun `dragging the grip down grows the bottom edge one to one and the width by the aspect`() {
        assertNear(156f + 100f * 0.46f, AgentPipSizing.resizedWidth(156f, dxPx = 0f, dyPx = 100f, aspect = 0.46f, density = 1f))
    }

    @Test fun `dragging the grip left grows the left edge one to one and right shrinks`() {
        // Right-anchored window: the left edge follows the finger, so left = larger, right = smaller.
        assertNear(176f, AgentPipSizing.resizedWidth(156f, dxPx = -20f, dyPx = 0f, aspect = 0.46f, density = 1f))
        assertNear(136f, AgentPipSizing.resizedWidth(156f, dxPx = 20f, dyPx = 0f, aspect = 0.46f, density = 1f))
    }

    @Test fun `diagonal drag combines both axes and px are converted to dp`() {
        // density 2: 100 px left = 50 dp, 100 px down * 0.46 = 46 px = 23 dp of width.
        assertNear(156f + 50f + 23f, AgentPipSizing.resizedWidth(156f, dxPx = -100f, dyPx = 100f, aspect = 0.46f, density = 2f))
    }

    @Test fun `resize is clamped to the supported width range`() {
        assertEquals(104f, AgentPipSizing.resizedWidth(156f, dxPx = 500f, dyPx = -500f, aspect = 0.46f, density = 1f), 0f)
        assertEquals(300f, AgentPipSizing.resizedWidth(156f, dxPx = -500f, dyPx = 500f, aspect = 0.46f, density = 1f), 0f)
        assertEquals(156f, AgentPipSizing.resizedWidth(156f, dxPx = 0f, dyPx = 0f, aspect = 0.46f, density = 1f), 0f)
        assertEquals(AgentPipSizing.DEFAULT_WIDTH_DP, AgentPipSizing.resizedWidth(156f, dxPx = Float.NaN, dyPx = 0f, aspect = 0.46f, density = 1f), 0f)
    }

    @Test fun `resize target is fitted to the current area so no value overflows`() {
        val fitted = AgentPipSizing.resizedToFit(
            startWidthDp = 156f, dxPx = -1000f, dyPx = 0f, aspect = 0.46f, density = 1f,
            availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f,
        )
        assertNear((573f - 104f) * 0.46f, fitted)
        assertTrue(fitted <= AgentPipSizing.MAX_WIDTH_DP)

        val grownDown = AgentPipSizing.resizedToFit(
            startWidthDp = 156f, dxPx = 0f, dyPx = 100f, aspect = 0.46f, density = 1f,
            availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f,
        )
        assertNear(202f, grownDown)

        val manualFit = AgentPipSizing.resizedToFit(
            startWidthDp = 156f, dxPx = -300f, dyPx = 0f, aspect = 0.46f, density = 1f,
            availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 200f,
        )
        assertNear((573f - 200f) * 0.46f, manualFit)

        val shrunk = AgentPipSizing.resizedToFit(
            startWidthDp = 156f, dxPx = 200f, dyPx = 0f, aspect = 0.46f, density = 1f,
            availableWidthDp = 370f, availableHeightDp = 573f, chromeDp = 104f,
        )
        assertEquals(AgentPipSizing.MIN_WIDTH_DP, shrunk, 0f)
    }

    // endregion

    // region position clamp

    @Test fun `window stays inside the parent while dragging`() {
        val parentW = 1080f
        val parentH = 2000f
        val window = 468f to 1200f
        fun clamp(x: Float, y: Float) = AgentPipSizing.clampPosition(AgentPipSizing.Position(x, y), window.first, window.second, parentW, parentH)

        assertEquals(AgentPipSizing.Position(-612f, 0f), clamp(-1000f, -5f))
        assertEquals(AgentPipSizing.Position(0f, 800f), clamp(100f, 1000f))
        assertEquals(AgentPipSizing.Position(-300f, 500f), clamp(-300f, 500f))
    }

    @Test fun `a window larger than the parent pins to the origin`() {
        val p = AgentPipSizing.clampPosition(AgentPipSizing.Position(-50f, 50f), 1200f, 2400f, 1080f, 2000f)
        assertEquals(AgentPipSizing.Position(0f, 0f), p)
    }

    @Test fun `after growing the window the old offset is re-clamped inside the parent`() {
        // 300 dp wide and dragged far left (x = -700), then grown to 900 dp: the old offset would
        // put the left edge far past the parent's left edge, so it is pulled back to -180.
        val parent = 1080f
        val old = AgentPipSizing.clampPosition(AgentPipSizing.Position(-700f, 400f), 300f, 700f, parent, 2000f)
        assertEquals(-700f, old.x, 0f)
        val resized = AgentPipSizing.clampPosition(old, 900f, 1600f, parent, 2000f)
        assertEquals(-180f, resized.x, 0f)
        assertEquals(400f, resized.y, 0f)
    }

    // endregion
}
