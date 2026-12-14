package io.github.jackwener.dsh.core.screen

import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.view.Surface
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

/**
 * The app-process end of the virtual display (Mika's AgentDisplay):
 *
 * The shell creates the VirtualDisplay on [surface], which belongs to an ImageReader owned here.
 * Frames never cross Binder as JPEG any more; the latest RGBA frame is kept locally for the PiP,
 * model screenshots, OCR and protected-page detection. The shell still owns the display, focus,
 * mute and task layer.
 *
 * The listener always drains the ImageReader so the producer never stalls, but converts at most
 * ~40 frames/s; a still screen reuses the last bitmap. [latestJpeg] takes a copy outside the lock,
 * so a new frame arriving during encoding cannot recycle memory in use.
 */
class AgentDisplay(width: Int, height: Int) {
    private val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
    val surface: Surface = reader.surface
    private val thread = HandlerThread("dsh-agent-display").apply { start() }
    private val handler = Handler(thread.looper)
    private val lock = Any()
    private var latest: Bitmap? = null
    private var latestAt = 0L
    private var lastConvertAt = 0L
    @Volatile private var released = false

    init {
        reader.setOnImageAvailableListener({ r -> onFrame(r) }, handler)
    }

    private fun onFrame(r: ImageReader) {
        if (released) return
        val image = runCatching { r.acquireLatestImage() }.getOrNull() ?: return
        try {
            val now = SystemClock.elapsedRealtime()
            // Throttle the expensive RGBA -> Bitmap copy; the newest image is still consumed and closed.
            if (now - lastConvertAt < FRAME_INTERVAL_MS) return
            lastConvertAt = now
            val plane = image.planes[0]
            val pixelStride = plane.pixelStride
            val rowStride = plane.rowStride
            val padding = rowStride - pixelStride * image.width
            val raw = Bitmap.createBitmap(image.width + padding / pixelStride, image.height, Bitmap.Config.ARGB_8888)
            raw.copyPixelsFromBuffer(plane.buffer)
            val cropped = if (padding == 0) raw else Bitmap.createBitmap(raw, 0, 0, image.width, image.height).also { raw.recycle() }
            synchronized(lock) {
                if (!released) {
                    latest?.recycle()
                    latest = cropped
                    latestAt = now
                } else cropped.recycle()
            }
        } finally {
            image.close()
        }
    }

    /** Newest frame as JPEG, optionally scaled to [maxWidth] px; null before the first frame. */
    suspend fun latestJpeg(maxWidth: Int): ByteArray? = withContext(Dispatchers.Default) {
        val source = synchronized(lock) { latest?.copy(Bitmap.Config.ARGB_8888, false) } ?: return@withContext null
        try {
            val scaled = if (maxWidth in 1 until source.width) {
                Bitmap.createScaledBitmap(source, maxWidth, source.height * maxWidth / source.width, true)
            } else source
            val out = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, if (scaled === source) 80 else 70, out)
            if (scaled !== source) scaled.recycle()
            out.toByteArray()
        } finally {
            source.recycle()
        }
    }

    /** True when every sampled pixel of the latest frame is black (a FLAG_SECURE page). */
    fun isBlack(): Boolean = synchronized(lock) {
        val bmp = latest ?: return@synchronized false
        if (bmp.isRecycled) return@synchronized false
        for (y in 0 until 32) for (x in 0 until 32) {
            val p = bmp.getPixel(x * (bmp.width - 1) / 31, y * (bmp.height - 1) / 31)
            if ((p shr 16 and 0xff) + (p shr 8 and 0xff) + (p and 0xff) > 6) return@synchronized false
        }
        true
    }

    /** Age of the latest frame in elapsed-realtime milliseconds, or null before the first frame. */
    fun latestFrameAt(): Long? = synchronized(lock) { latestAt.takeIf { latest != null } }

    /**
     * Average luma (0..255) of the app content just below the status bar, used to choose light/dark
     * mirrored status-bar icons. The status bar window itself is part of [latest], so sample below
     * [barHeight] instead of at the very top. Returns 128 before any frame.
     */
    fun topLuma(barHeight: Int): Int = synchronized(lock) {
        val bmp = latest ?: return@synchronized 128
        if (bmp.isRecycled) return@synchronized 128
        val y0 = (barHeight + 8).coerceAtMost(bmp.height - 1)
        val y1 = (barHeight + 40).coerceAtMost(bmp.height)
        var sum = 0L
        var n = 0
        for (i in 0 until 16) {
            val x = i * (bmp.width - 1) / 15
            var y = y0
            while (y < y1) {
                val p = bmp.getPixel(x, y)
                sum += ((p shr 16 and 0xff) * 299 + (p shr 8 and 0xff) * 587 + (p and 0xff) * 114) / 1000
                n++
                y += 8
            }
        }
        if (n == 0) 128 else (sum / n).toInt()
    }

    /**
     * Stop producing frames. Call after the shell released the VirtualDisplay (closing the
     * producer first avoids a frame arriving into a closed reader); idempotent.
     */
    fun release() {
        if (released) return
        released = true
        runCatching { reader.setOnImageAvailableListener(null, null) }
        runCatching { reader.close() }
        runCatching { thread.quitSafely() }
        synchronized(lock) {
            latest?.recycle()
            latest = null
            latestAt = 0L
        }
    }

    companion object {
        /** At most ~40 conversions/s; the UI still polls at its own cadence. */
        private const val FRAME_INTERVAL_MS = 25L
    }
}
