package io.github.jackwener.dsh.core.screen

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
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

/**
 * A real status-bar window on a DSH virtual display, adapted from Mika-dev's
 * `cap/phone/display/StatusBarWindows.kt` (Apache-2.0). A window is required because
 * `screencap -d <id>` only sees windows that really exist on that display; drawing the bar only
 * in the PiP would be invisible to system captures, recordings and other screen readers.
 *
 * The app process owns the virtual display, so the window is added with the display context
 * (TYPE_APPLICATION_OVERLAY, which needs SYSTEM_ALERT_WINDOW; failure is non-fatal to the screen).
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
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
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
internal class StatusBarWindow(private val wm: WindowManager, private val view: StatusBarView) {
    @Volatile private var removed = false

    @Synchronized
    fun remove() {
        if (removed) return
        removed = true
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
     */
    fun attach(context: Context, displayId: Int, screenWidth: Int, screenHeight: Int): StatusBarWindow? =
        runCatching {
            // View creation/addView need the main Looper (otherwise "Can't create handler"). The
            // shell helper process can't add app windows at all; this must stay in the app process.
            if (Looper.myLooper() != Looper.getMainLooper()) {
                Log.w(TAG, "attach(display $displayId) called off the main thread")
                return@runCatching null
            }
            val dm = context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
            val display = dm.getDisplay(displayId) ?: return@runCatching null
            val displayContext = context.createDisplayContext(display)
            val wm = displayContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            // Same scale as the phone's system status bar: about 5.4% of the display height.
            val barHeight = (screenHeight * 0.054f).toInt().coerceAtLeast(48)
            val view = StatusBarView(displayContext, barHeight)
            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                barHeight,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                    WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                android.graphics.PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                x = 0
                y = 0
                title = "dsh-status-bar-$displayId"
            }
            wm.addView(view, params)
            StatusBarWindow(wm, view)
        }.onFailure { Log.w(TAG, "status bar attach failed on display $displayId", it) }.getOrNull()

    private const val TAG = "StatusBarWindows"
}
