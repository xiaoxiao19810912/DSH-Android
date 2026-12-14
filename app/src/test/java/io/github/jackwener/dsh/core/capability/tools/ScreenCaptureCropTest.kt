package io.github.jackwener.dsh.core.capability.tools

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Optional screen_capture crop: clamped to the screen; omitted sides run to the edge. */
class ScreenCaptureCropTest {
    @Test fun `no crop arguments means the whole screen`() {
        assertNull(captureCrop(1080, 2400, null, null, null, null))
    }

    @Test fun `a full explicit region is kept`() {
        val c = captureCrop(1080, 2400, 100, 800, 880, 1000)
        assertEquals(CaptureCrop(100, 800, 880, 1000), c)
    }

    @Test fun `omitted width and height run to the screen edge`() {
        assertEquals(CaptureCrop(100, 800, 980, 1600), captureCrop(1080, 2400, 100, 800, null, null))
        assertEquals(CaptureCrop(0, 0, 1080, 900), captureCrop(1080, 2400, null, null, null, 900))
    }

    @Test fun `out-of-screen values are clamped`() {
        assertEquals(CaptureCrop(1000, 2300, 80, 100), captureCrop(1080, 2400, 1000, 2300, 500, 500))
        assertEquals(CaptureCrop(1079, 2399, 1, 1), captureCrop(1080, 2400, 1200, 9999, 500, 500))
        assertEquals(CaptureCrop(0, 0, 1, 1), captureCrop(1080, 2400, -50, -50, 0, 0))
    }

    @Test fun `a degenerate screen has no crop`() {
        assertNull(captureCrop(0, 2400, 10, 10, 100, 100))
        assertNull(captureCrop(1080, 0, 10, 10, 100, 100))
    }
}
