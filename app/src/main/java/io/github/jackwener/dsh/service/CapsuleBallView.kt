package io.github.jackwener.dsh.service

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Shader
import android.view.View
import android.view.animation.LinearInterpolator
import io.github.jackwener.dsh.R

/**
 * Mika-style floating capsule ball: a 40dp glass orb inside a 56dp window (8dp shadow room), with
 * a status ring drawn by the view itself instead of swapping bitmap assets:
 *
 * - agent working: a blue arc rotates around the orb;
 * - waiting for the user: a full orange ring breathes;
 * - done / failed / stopped: green / red / grey ring, matching the capsule pill's wording;
 * - idle: the plain orb.
 *
 * The DSH logo stays in the middle. Touch handling, dragging and docking remain in
 * FloatingBallController, so this view is only the visual.
 */
internal class CapsuleBallView(context: Context) : View(context) {
    enum class Kind { Idle, Working, Needs, Done, Failed, Stopped }

    var kind: Kind = Kind.Idle
        set(value) {
            if (field == value) return
            field = value
            startAnimations()
            invalidate()
        }

    private val density = resources.displayMetrics.density
    private val orbRadius = 20f * density
    private val ringRadius = 22.5f * density
    private val logo = context.getDrawable(R.drawable.ic_stat_dsh)
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val edgePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 1f * density
        color = 0x35FFFFFF
    }
    private val ringTrack = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2.2f * density
        color = 0x33FFFFFF
        strokeCap = Paint.Cap.ROUND
    }
    private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2.2f * density
        strokeCap = Paint.Cap.ROUND
    }
    private var ringAngle = 0f
    private var breathe = 0f
    private var animator: ValueAnimator? = null

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        startAnimations()
    }

    override fun onDetachedFromWindow() {
        stopAnimations()
        super.onDetachedFromWindow()
    }

    private fun stopAnimations() {
        animator?.cancel()
        animator = null
    }

    private fun startAnimations() {
        stopAnimations()
        when (kind) {
            Kind.Working -> animator = ValueAnimator.ofFloat(0f, 360f).apply {
                duration = 1_200L
                repeatCount = ValueAnimator.INFINITE
                interpolator = LinearInterpolator()
                addUpdateListener { ringAngle = it.animatedValue as Float; invalidate() }
                start()
            }
            Kind.Needs -> animator = ValueAnimator.ofFloat(0f, 1f).apply {
                duration = 700L
                repeatMode = ValueAnimator.REVERSE
                repeatCount = ValueAnimator.INFINITE
                addUpdateListener { breathe = it.animatedValue as Float; invalidate() }
                start()
            }
            else -> Unit
        }
    }

    override fun onDraw(canvas: Canvas) {
        val cx = width / 2f
        val cy = height / 2f
        // Soft shadow inside the 8dp window margin.
        fillPaint.shader = null
        fillPaint.color = 0x55000000
        canvas.drawCircle(cx, cy + 1.5f * density, orbRadius + 2f * density, fillPaint)
        fillPaint.shader = RadialGradient(
            cx - orbRadius * 0.35f, cy - orbRadius * 0.4f, orbRadius * 1.8f,
            intArrayOf(0xFF242832.toInt(), 0xF20F1115.toInt(), 0xFF07080C.toInt()),
            floatArrayOf(0f, 0.58f, 1f), Shader.TileMode.CLAMP,
        )
        canvas.drawCircle(cx, cy, orbRadius, fillPaint)
        fillPaint.shader = null
        canvas.drawCircle(cx, cy, orbRadius, edgePaint)

        when (kind) {
            Kind.Working -> {
                canvas.drawCircle(cx, cy, ringRadius, ringTrack)
                ringPaint.color = Color.rgb(0x41, 0x76, 0xE6)
                ringPaint.alpha = 255
                canvas.drawArc(cx - ringRadius, cy - ringRadius, cx + ringRadius, cy + ringRadius, ringAngle - 90f, 255f, false, ringPaint)
            }
            Kind.Needs -> {
                ringPaint.color = Color.rgb(0xF5, 0x9E, 0x0B)
                ringPaint.alpha = (140 + 115 * breathe).toInt().coerceIn(0, 255)
                canvas.drawCircle(cx, cy, ringRadius, ringPaint)
            }
            Kind.Done -> drawFullRing(canvas, cx, cy, Color.rgb(0x22, 0xC5, 0x5E))
            Kind.Failed -> drawFullRing(canvas, cx, cy, Color.rgb(0xEF, 0x44, 0x44))
            Kind.Stopped -> drawFullRing(canvas, cx, cy, Color.rgb(0x9C, 0xA3, 0xAF))
            Kind.Idle -> Unit
        }

        logo?.let { d ->
            val size = (24f * density).toInt()
            val half = size / 2
            d.setBounds((cx - half).toInt(), (cy - half).toInt(), (cx + half).toInt(), (cy + half).toInt())
            d.draw(canvas)
        }
    }

    private fun drawFullRing(canvas: Canvas, cx: Float, cy: Float, color: Int) {
        ringPaint.color = color
        ringPaint.alpha = 255
        canvas.drawCircle(cx, cy, ringRadius, ringPaint)
    }
}
