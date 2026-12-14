package io.github.jackwener.dsh.service

import android.accessibilityservice.AccessibilityService
import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.DrawableRes
import io.github.jackwener.dsh.R
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Mika-style shortcut arc for the floating capsule (adapted from Mika-dev's CapsuleArc/ArcLayout):
 * tapping the ball when it is not asking for the user expands a short vertical arc of circular
 * shortcuts along the docked edge. Each entry is an actual clickable row (icon + label), and tapping
 * anywhere outside closes the arc. No foreground service or separate accessibility node tree.
 */
internal class FloatingBallArc(
    private val service: AccessibilityService,
    private val wm: WindowManager,
    private val onClosed: () -> Unit = {},
) {
    enum class Tone { Primary, Status, Done, Plain, Quiet }

    data class Item(
        val label: String,
        @DrawableRes val icon: Int,
        val tone: Tone = Tone.Plain,
        val onClick: () -> Unit,
    )

    private var root: FrameLayout? = null
    val isShowing: Boolean get() = root != null
    fun isVisible(): Boolean = root?.visibility == View.VISIBLE

    fun show(items: List<Item>, sideRight: Boolean, ballCx: Int, ballCy: Int, screenW: Int, screenH: Int): Boolean {
        if (root != null) close()
        if (items.isEmpty()) return false
        val density = service.resources.displayMetrics.density
        val half = ceil(BUTTON_DP * density / 2).toInt()
        val top = (TOP_INSET_DP * density).toInt() + half
        val bottom = screenH - (BOTTOM_INSET_DP * density).toInt() - half
        val spots = arcSpots(items.size, sideRight, ballCx, ballCy, top, bottom, density)
        val rootView = FrameLayout(service).apply {
            setBackgroundColor(Color.TRANSPARENT)
            isClickable = true
            contentDescription = service.getString(R.string.ball_arc_collapse)
            setOnClickListener { close() }
        }
        val maxLabel = minOf((180 * density).toInt(), screenW - (32 * density).toInt() - (BUTTON_DP * density).toInt() - (8 * density).toInt())
        val rows = mutableListOf<View>()
        items.forEachIndexed { i, item ->
            val row = buildRow(item, sideRight, maxLabel)
            row.measure(
                View.MeasureSpec.makeMeasureSpec(screenW, View.MeasureSpec.AT_MOST),
                View.MeasureSpec.makeMeasureSpec((BUTTON_DP * density).toInt() * 2, View.MeasureSpec.AT_MOST),
            )
            rows += row
        }
        rows.forEachIndexed { i, row ->
            val spot = spots[i]
            val w = row.measuredWidth
            val h = row.measuredHeight
            // For right-docked arcs the button is the row's right edge (spot.x + half); for left
            // arcs it is the left edge, so the rows grow toward the middle of the screen.
            val x = if (sideRight) spot.x + half - w else spot.x - half
            val y = spot.y - h / 2
            row.layoutParams = FrameLayout.LayoutParams(w, h).apply {
                leftMargin = x.coerceAtLeast(0)
                topMargin = y.coerceAtLeast(0)
            }
            rootView.addView(row)
        }
        val lp = WindowManager.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            title = "dsh-capsule-arc"
            if (android.os.Build.VERSION.SDK_INT >= 30) fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        if (runCatching { wm.addView(rootView, lp) }.isFailure) {
            rootView.removeAllViews()
            return false
        }
        root = rootView
        // Grow from the capsule like Mika's arc (buttons fan out from the ball's centre).
        rows.forEachIndexed { i, row ->
            val spot = spots[i]
            val rowCenterX = row.layoutParams.let { (it as FrameLayout.LayoutParams).leftMargin } + row.measuredWidth / 2
            val rowCenterY = (row.layoutParams as FrameLayout.LayoutParams).topMargin + row.measuredHeight / 2
            row.alpha = 0f
            row.scaleX = 0.35f
            row.scaleY = 0.35f
            row.translationX = (ballCx - rowCenterX).toFloat()
            row.translationY = (ballCy - rowCenterY).toFloat()
            row.pivotX = row.measuredWidth / 2f
            row.pivotY = row.measuredHeight / 2f
            val delay = i * 26L
            val animate = row.animate().alpha(1f).scaleX(1f).scaleY(1f)
                .translationX(0f).translationY(0f).setStartDelay(delay).setDuration(260L)
                .setInterpolator(DecelerateInterpolator()).setListener(object : AnimatorListenerAdapter() {
                    override fun onAnimationEnd(animation: Animator) { row.translationX = 0f; row.translationY = 0f }
                })
            animate.start()
        }
        return true
    }

    fun setVisible(visible: Boolean) {
        root?.visibility = if (visible) View.VISIBLE else View.GONE
    }

    fun close() {
        val had = root != null
        root?.let { r ->
            r.animate().cancel()
            runCatching { wm.removeViewImmediate(r) }
        }
        root = null
        if (had) onClosed()
    }

    private fun buildRow(item: Item, sideRight: Boolean, maxLabel: Int): LinearLayout {
        val density = service.resources.displayMetrics.density
        val button = (BUTTON_DP * density).toInt()
        val c = toneColors(item.tone)
        val icon = ImageView(service).apply {
            setImageResource(item.icon)
            setColorFilter(c.second)
            setPadding((12 * density).toInt(), (12 * density).toInt(), (12 * density).toInt(), (12 * density).toInt())
            scaleType = ImageView.ScaleType.FIT_CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(c.first)
                setStroke((1 * density).toInt(), 0x44FFFFFF)
            }
            layoutParams = LinearLayout.LayoutParams(button, button)
        }
        val label = TextView(service).apply {
            text = item.label
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            maxWidth = maxLabel
            setPadding((10 * density).toInt(), (5 * density).toInt(), (10 * density).toInt(), (5 * density).toInt())
            background = GradientDrawable().apply {
                cornerRadius = 14 * density
                setColor(0xE61A1D24.toInt())
                setStroke((1 * density).toInt(), 0x33FFFFFF)
            }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                marginStart = (8 * density).toInt(); marginEnd = (8 * density).toInt()
            }
        }
        return LinearLayout(service).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            contentDescription = item.label
            if (sideRight) { addView(label); addView(icon) } else { addView(icon); addView(label) }
            setOnClickListener {
                close()
                item.onClick()
            }
        }
    }

    /** Same geometry as Mika's ArcLayout: a circular fan anchored at the capsule, fitted to the screen. */
    private fun arcSpots(n: Int, sideRight: Boolean, cx: Int, cy: Int, top: Int, bottom: Int, density: Float): List<Spot> {
        if (n <= 0) return emptyList()
        val span = if (n >= 6) 160.0 else 150.0
        val nominal = ((if (n >= 6) 165 else 124) * density).toDouble()
        val button = (BUTTON_DP * density).toDouble()
        val buttonHalf = ceil(button / 2).toInt()
        val r = fitRadius(n, span, nominal, button, (bottom - top - 2 * buttonHalf).coerceAtLeast(1))
        val dir = if (sideRight) -1 else 1
        val raw = List(n) { i ->
            val theta = Math.toRadians(if (n == 1) 0.0 else -span / 2 + i * span / (n - 1))
            Spot(cx + dir * (cos(theta) * r).roundToInt(), cy + (sin(theta) * r).roundToInt())
        }
        val upper = raw.first().y - buttonHalf
        val lower = raw.last().y + buttonHalf
        var shift = minOf(0, bottom - lower)
        if (upper + shift < top) shift = top - upper
        return raw.map { it.copy(y = it.y + shift) }
    }

    private fun fitRadius(n: Int, span: Double, nominal: Double, button: Double, room: Int): Double {
        if (n < 2) return nominal
        val reach = sin(Math.toRadians(span / 2))
        if (2 * reach * nominal <= room) return nominal
        val floor = button / (2 * sin(Math.toRadians(span / (n - 1) / 2))) + 1
        return maxOf((room - 1) / (2 * reach), floor).coerceAtMost(nominal)
    }

    private fun toneColors(tone: Tone): Pair<Int, Int> = when (tone) {
        Tone.Primary -> 0xFF4176E6.toInt() to Color.WHITE
        Tone.Status -> 0xFF263A66.toInt() to 0xFF7AA7FF.toInt()
        Tone.Done -> 0xFF1E3A2A.toInt() to 0xFF22C55E.toInt()
        Tone.Quiet -> 0xCC1A1D24.toInt() to 0xFF9CA3AF.toInt()
        Tone.Plain -> 0xEE1A1D24.toInt() to Color.WHITE
    }

    private data class Spot(val x: Int, val y: Int)

    private companion object {
        const val BUTTON_DP = 46
        const val TOP_INSET_DP = 48
        const val BOTTOM_INSET_DP = 48
    }
}
