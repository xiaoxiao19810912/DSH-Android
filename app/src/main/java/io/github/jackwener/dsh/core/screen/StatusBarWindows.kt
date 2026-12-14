package io.github.jackwener.dsh.core.screen

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
import android.graphics.RectF
import android.hardware.display.DisplayManager
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.text.format.DateFormat
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import java.util.Date
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import io.github.jackwener.dsh.service.DshAccessibilityService
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * A real status-bar window on a DSH virtual display, adapted from Mika-dev's
 * `cap/phone/display/StatusBarWindows.kt` (Apache-2.0).
 *
 * A virtual display has no SystemUI, so a real window is required for `screencap -d <id>` and the
 * PiP to see the bar. The first version drew its own dark strip with time and battery only; that
 * looked visibly different from the real status bar (missing network/battery icons and wrong icon
 * colour on light pages). This version mirrors the real main-display status bar—cropped and
 * background-masked to an icon mask—into the real window, and tints it light/dark according to the
 * virtual app's top background. It still is not a SystemUI instance, but the icons, time, battery,
 * spacing and colour now follow the real screen instead of a hand-drawn mock.
 */
@SuppressLint("ViewConstructor")
internal class StatusBarView(context: Context, private val barHeight: Int) : View(context) {
    private val timePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = barHeight * 0.42f
        isFakeBoldText = true
    }
    private val smallPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = barHeight * 0.36f
    }
    private val bgPaint = Paint().apply { color = 0x66000000 }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val batteryRect = RectF()
    private val mirrorPaint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val dst = RectF()
    private var mirror: Bitmap? = null
    private var mirrorTint = Color.WHITE

    private val ticker = object : Runnable {
        override fun run() {
            invalidate()
            postDelayed(this, 15_000L)
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        post(ticker)
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(ticker)
        mirror?.recycle()
        mirror = null
        super.onDetachedFromWindow()
    }

    /** Icons are an alpha-masked copy of the real status bar; all pixels get [tint]. */
    fun setMirror(bitmap: Bitmap?, tint: Int) {
        if (!isAttachedToWindow) {
            if (bitmap != null && bitmap !== mirror) bitmap.recycle()
            return
        }
        if (mirror !== bitmap) {
            mirror?.recycle()
            mirror = bitmap
        }
        mirrorTint = tint
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val m = mirror
        if (m != null && !m.isRecycled) {
            mirrorPaint.colorFilter = PorterDuffColorFilter(mirrorTint, PorterDuff.Mode.SRC_IN)
            dst.set(0f, 0f, w, h)
            canvas.drawBitmap(m, null, dst, mirrorPaint)
            return
        }

        // Fallback until the first real-bar mirror arrives (or when screenshot fails, e.g. a
        // FLAG_SECURE page on the main display): the old self-drawn time/battery strip.
        canvas.drawRect(0f, 0f, w, h, bgPaint)
        val pad = h * 0.45f
        val baseline = h / 2f - (timePaint.descent() + timePaint.ascent()) / 2f
        canvas.drawText(DateFormat.format("HH:mm", Date()).toString(), pad, baseline, timePaint)

        val pct = batteryPercent().coerceIn(0, 100)
        val pctText = "$pct%"
        val textW = smallPaint.measureText(pctText)
        val batW = h * 0.72f
        val batH = h * 0.34f
        val batLeft = w - pad - batW
        val batTop = (h - batH) / 2f
        batteryRect.set(batLeft, batTop, batLeft + batW, batTop + batH)
        fillPaint.color = 0x66FFFFFF
        canvas.drawRoundRect(batteryRect, batH * 0.3f, batH * 0.3f, fillPaint)
        fillPaint.color = if (pct <= 20) 0xFFFF5252.toInt() else Color.WHITE
        val inner = RectF(batteryRect)
        inner.right = batteryRect.left + batteryRect.width() * pct / 100f
        if (inner.right > inner.left) canvas.drawRoundRect(inner, batH * 0.3f, batH * 0.3f, fillPaint)
        canvas.drawText(pctText, batLeft - textW - h * 0.25f, baseline, smallPaint)
    }

    private fun batteryPercent(): Int {
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager ?: return 0
        return bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
    }
}

/** Handle of one status bar; [remove] must run before the display is released. */
internal class StatusBarWindow(private val wm: WindowManager, private val view: StatusBarView, private val job: Job) {
    @Volatile private var removed = false

    @Synchronized
    fun remove() {
        if (removed) return
        removed = true
        job.cancel()
        // Added from the main thread; removing from a worker (release/recreate) must also run there.
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runCatching { wm.removeViewImmediate(view) }
        } else {
            val done = CountDownLatch(1)
            Handler(Looper.getMainLooper()).post {
                runCatching { wm.removeViewImmediate(view) }
                done.countDown()
            }
            runCatching { done.await(1, TimeUnit.SECONDS) }
        }
    }
}

internal object StatusBarWindows {
    /**
     * Attach a status bar to [displayId]. Returns null when the system refuses the window (no
     * SYSTEM_ALERT_WINDOW, display gone, an OEM restriction); the screen keeps working without it.
     *
     * [mirror] captures the main display (overlays left alone—do not blink the ball every refresh);
     * [topLuma] returns the virtual app's brightness just below the bar so the mirrored icons can be
     * tinted dark on light pages and white on dark pages.
     */
    fun attach(
        context: Context,
        displayId: Int,
        screenWidth: Int,
        screenHeight: Int,
        mirror: (suspend () -> Bitmap?)? = null,
        topLuma: ((Int) -> Int)? = null,
    ): StatusBarWindow? =
        runCatching {
            // View creation/addView need the main Looper (otherwise "Can't create handler"). The
            // shell helper process can't add app windows at all; this must stay in the app process.
            if (Looper.myLooper() != Looper.getMainLooper()) {
                Log.w(TAG, "attach(display $displayId) called off the main thread")
                return@runCatching null
            }
            val dm = context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
            val display = dm.getDisplay(displayId) ?: return@runCatching null
            // Match the real status bar height when the framework exposes it; HyperOS's bar is
            // taller than the generic 5.4% estimate.
            val framework = runCatching {
                val id = context.resources.getIdentifier("status_bar_height", "dimen", "android")
                if (id > 0) context.resources.getDimensionPixelSize(id) else 0
            }.getOrDefault(0)
            val barHeight = maxOf(framework, (screenHeight * 0.054f).toInt()).coerceAtLeast(48)
            // TYPE_APPLICATION_OVERLAY is clamped to alpha 0.8 by this HyperOS build, so a dark strip
            // looked washed out and could not match the real bar. The accessibility service's
            // overlay window is not clamped; try it first and fall back to the SAW window.
            fun add(base: Context, type: Int): StatusBarWindow? {
                val ctx = base.createDisplayContext(display)
                val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
                val view = StatusBarView(ctx, barHeight)
                val params = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    barHeight,
                    type,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                        WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    android.graphics.PixelFormat.TRANSLUCENT,
                ).apply {
                    gravity = Gravity.TOP or Gravity.START
                    x = 0
                    y = 0
                    alpha = 1f
                    title = "dsh-status-bar-$displayId"
                }
                return runCatching { wm.addView(view, params) }.map {
                    val job = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate).launch {
                        var haveMirror = false
                        while (isActive) {
                            val shot = runCatching { mirror?.invoke() }.getOrNull()
                            if (shot != null) {
                                val icons = withContext(Dispatchers.Default) { maskStatusBar(shot, barHeight) }
                                runCatching { shot.recycle() }
                                if (icons != null) {
                                    val luma = topLuma?.invoke(barHeight) ?: 128
                                    // Real system icons are monochrome per bar: dark on light pages, white on dark.
                                    view.setMirror(icons, if (luma > 140) 0xFF1A1A1A.toInt() else Color.WHITE)
                                    haveMirror = true
                                }
                            }
                            // DSH may still be coming to the foreground (Ask/Talk/Type); retry quickly
                            // until the first real bar is available, then refresh slowly.
                            delay(if (haveMirror) MIRROR_REFRESH_MS else 1_000L)
                        }
                    }
                    StatusBarWindow(wm, view, job)
                }.getOrNull()
            }
            val a11y = DshAccessibilityService.instance
            return@runCatching (if (a11y != null) add(a11y, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY) else null)
                ?: add(context, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY)
        }.onFailure { Log.w(TAG, "status bar attach failed on display $displayId", it) }.getOrNull()

    /**
     * Turn the real status bar strip into an icon mask: take the median luma as the bar background
     * and derive alpha from each pixel's difference from it. This works for both white icons on a
     * dark bar and dark icons on a light bar; the window tints the mask afterwards.
     */
    private fun maskStatusBar(full: Bitmap, barHeight: Int): Bitmap? {
        val w = full.width
        val h = minOf(barHeight, full.height)
        if (w <= 0 || h <= 0) return null
        val px = IntArray(w * h)
        full.getPixels(px, 0, w, 0, 0, w, h)
        val lum = IntArray(w * h)
        for (i in px.indices) {
            val c = px[i]
            lum[i] = (((c shr 16) and 0xFF) * 299 + ((c shr 8) and 0xFF) * 587 + (c and 0xFF) * 114) / 1000
        }
        val sorted = lum.copyOf()
        sorted.sort()
        val bg = if (sorted.isNotEmpty()) sorted[sorted.size / 2] else 0
        val out = IntArray(w * h)
        for (i in px.indices) {
            val a = (abs(lum[i] - bg) * 255 / ALPHA_RAMP).coerceIn(0, 255)
            out[i] = (a shl 24) or (px[i] and 0x00FFFFFF)
        }
        return Bitmap.createBitmap(out, w, h, Bitmap.Config.ARGB_8888)
    }

    private const val TAG = "StatusBarWindows"
    private const val MIRROR_REFRESH_MS = 5_000L
    private const val ALPHA_RAMP = 55
}
