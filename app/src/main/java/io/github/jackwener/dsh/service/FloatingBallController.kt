package io.github.jackwener.dsh.service

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.Intent
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.hardware.input.InputManager
import android.os.Build
import android.os.SystemClock
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.RoundedCorner
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.TextView
import android.widget.Toast
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import io.github.jackwener.dsh.MainActivity
import io.github.jackwener.dsh.R
import io.github.jackwener.dsh.core.capability.AgentScreen
import io.github.jackwener.dsh.core.capability.CapabilityHub
import io.github.jackwener.dsh.core.capability.LiveCall
import io.github.jackwener.dsh.core.data.SettingsRepository
import io.github.jackwener.dsh.core.platform.ActivityStarts
import io.github.jackwener.dsh.core.platform.DeviceShell
import io.github.jackwener.dsh.core.session.Block
import io.github.jackwener.dsh.core.session.RowStatus
import io.github.jackwener.dsh.core.session.SessionStore
import io.github.jackwener.dsh.feature.conversation.ToolPresentation
import io.github.jackwener.dsh.feature.quick.QuickActivity
import io.github.jackwener.dsh.feature.quick.ScreenContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs

/**
 * Edge-docked floating button that opens the quick panel from any app. Hidden while our own UI is in front.
 * Pulses while a turn runs and turns orange when a conversation waits for the user; a tap then opens that
 * conversation (TapTargets), otherwise the quick panel;
 * a double tap sends the current screen to the quick panel.
 *
 * This is the Mika-style accessibility host: it lives inside [DshAccessibilityService] and adds
 * every window with TYPE_ACCESSIBILITY_OVERLAY, so no foreground service and no "display over
 * other apps" permission are needed. It is visible only while the user's floatingBall setting is on.
 * None of the windows shows in DSH's own screenshots ([withoutOverlays]).
 */
class FloatingBallController(
    private val service: AccessibilityService,
    private val store: SessionStore,
    private val settings: SettingsRepository,
    private val hub: CapabilityHub,
    private val agentScreen: AgentScreen,
    private val shell: DeviceShell,
) {
    private var started = false
    /** The user's floatingBall setting; the accessibility service exists even while the ball is off. */
    private var enabled = false
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var wm: WindowManager
    private var view: CapsuleBallView? = null
    private var capsule: TextView? = null
    /** The conversation the capsule speaks for (tap opens it). */
    private var capsuleSession: String? = null
    private var border: ControlBorder? = null
    private var borderPulse: ObjectAnimator? = null
    private var inFront = false
    private var dragging = false
    private var statusOn = true
    private var controlling = false
    /** The task whose state the ball/capsule is currently following. */
    private var focusedSession: String? = null
    private var focusedStatus: CapsuleStatus? = null
    @Volatile private var focusedTitle: String? = null
    /** Mika-style card window; created lazily and reused. */
    private var cardWindow: FloatingBallCard? = null
    /** Mika-style shortcut arc; created lazily and reused. */
    private var arc: FloatingBallArc? = null
    /** Captures in progress that asked for the overlays to be hidden, and when the first hid them (0: nothing was shown). */
    private var shotHides = 0
    private var hiddenAt = 0L
    private var destroyed = false
    private var singleTapCb: Runnable? = null
    private var longPressCb: Runnable? = null
    private val appInFront = object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
            inFront = true
            if (arc?.isShowing == true) arc?.close()
            render()
        }
        override fun onStop(owner: LifecycleOwner) { inFront = false; render() }
    }

    @SuppressLint("ClickableViewAccessibility")
    fun start() {
        if (started || destroyed) return
        wm = service.getSystemService(WindowManager::class.java)
        // Mika ball: a 40dp orb inside a 56dp window (8dp shadow room on each side).
        val size = dp(56)
        val margin = dp(4)
        val screenH = screenSize(wm).second
        val lp = WindowManager.LayoutParams(size, size, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = screenSize(wm).first - size - margin; y = screenH / 3
        }
        val v = CapsuleBallView(service).apply {
            contentDescription = service.getString(R.string.app_name)
            visibility = View.GONE
        }
        var downX = 0f; var downY = 0f; var startX = 0; var startY = 0
        var lastTap = 0L
        val singleTap = Runnable { if (!destroyed) open() }.also { singleTapCb = it }
        val doubleTapMs = ViewConfiguration.getDoubleTapTimeout().toLong()
        // A long press opens the quick panel already listening: speak a task in one step.
        var longPressed = false
        val longPress = Runnable {
            if (destroyed) return@Runnable
            longPressed = true; v.removeCallbacks(singleTap); lastTap = 0
            v.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS); openVoice()
        }.also { longPressCb = it }
        v.setOnTouchListener { _, e ->
            when (e.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = lp.x; startY = lp.y
                    longPressed = false; v.postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    lp.x = startX + (e.rawX - downX).toInt(); lp.y = startY + (e.rawY - downY).toInt()
                    runCatching { wm.updateViewLayout(v, lp) }
                    if (!dragging && (abs(e.rawX - downX) >= 12 || abs(e.rawY - downY) >= 12)) { dragging = true; v.removeCallbacks(longPress); render() }
                    true
                }
                MotionEvent.ACTION_CANCEL -> { v.removeCallbacks(longPress); dragging = false; placeCapsule(); render(); true }
                MotionEvent.ACTION_UP -> {
                    v.removeCallbacks(longPress)
                    dragging = false
                    if (longPressed) Unit
                    else if (abs(e.rawX - downX) < 12 && abs(e.rawY - downY) < 12) {
                        // A single tap waits out the double-tap window; a second tap inside it sends the screen instead.
                        if (e.eventTime - lastTap < doubleTapMs) { v.removeCallbacks(singleTap); lastTap = 0; sendScreen() }
                        else { lastTap = e.eventTime; v.postDelayed(singleTap, doubleTapMs) }
                    }
                    else {
                        // Re-read the size on every drop: rotation and fold changes move the far edge.
                        val screenW = screenSize(wm).first
                        lp.x = if (lp.x + size / 2 < screenW / 2) margin else screenW - size - margin
                        runCatching { wm.updateViewLayout(v, lp) }
                    }
                    placeCapsule(); render()
                    true
                }
                else -> false
            }
        }
        if (runCatching { wm.addView(v, lp) }.isFailure) return
        view = v
        addCapsule()
        active = this
        started = true
        ProcessLifecycleOwner.get().lifecycle.addObserver(appInFront)
        scope.launch {
            store.status.map { st -> st.entries.firstOrNull { it.value == RowStatus.Approval || it.value == RowStatus.Question }?.key to st.values.any { it == RowStatus.Running } }
                .distinctUntilChanged().collect { (waiting, running) -> show(waiting, running) }
        }
        scope.launch { settings.settings.map { it.ballStatus }.distinctUntilChanged().collect { statusOn = it; render() } }
        scope.launch { settings.settings.map { it.floatingBall }.distinctUntilChanged().collect {
            enabled = it
            if (!enabled) { cardWindow?.close(); arc?.close() }
            render()
        } }
        scope.launch { followStatus() }
        scope.launch { followControl() }
    }

    /** Ball, capsule and border visibility from the current state; the only place that changes it. */
    private fun render() {
        if (destroyed) return
        val shooting = shotHides > 0
        val arcOpen = arc?.isShowing == true
        view?.visibility = when { !enabled -> View.GONE; inFront -> View.GONE; shooting -> View.INVISIBLE; arcOpen -> View.GONE; else -> View.VISIBLE }
        capsule?.visibility = if (enabled && statusOn && !inFront && !shooting && !dragging && !arcOpen && capsuleSession != null) View.VISIBLE else View.GONE
        cardWindow?.setVisible(enabled && !inFront && !shooting && !arcOpen)
        arc?.setVisible(enabled && !inFront && !shooting)
        val showBorder = enabled && statusOn && controlling && !shooting && !arcOpen && (border != null || addBorder())
        border?.visibility = if (showBorder) View.VISIBLE else View.GONE
        if (showBorder && borderPulse == null) borderPulse = ObjectAnimator.ofFloat(border, View.ALPHA, 1f, 0.45f).apply {
            duration = 1200; repeatMode = ValueAnimator.REVERSE; repeatCount = ValueAnimator.INFINITE; start()
        } else if (!showBorder) { borderPulse?.cancel(); borderPulse = null }
    }

    private fun dp(v: Int) = (v * service.resources.displayMetrics.density).toInt()

    private fun addCapsule() {
        val c = TextView(service).apply {
            setTextColor(0xFFFFFFFF.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            setSingleLine(); ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), 0, dp(14), 0)
            compoundDrawablePadding = dp(8)
            background = GradientDrawable().apply {
                cornerRadius = dp(20).toFloat()
                setColor(CAPSULE_FILL)
                setStroke(dp(1), 0x33FFFFFF)
            }
            visibility = View.GONE
            setOnClickListener { open() }
        }
        val lp = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, dp(40), WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.START }
        if (runCatching { wm.addView(c, lp) }.isFailure) return
        capsule = c
        placeCapsule()
    }

    /** Beside the ball, on the side of the screen with room (the ball docks to an edge). */
    private fun placeCapsule() {
        val c = capsule ?: return
        val ball = view?.layoutParams as? WindowManager.LayoutParams ?: return
        val lp = c.layoutParams as? WindowManager.LayoutParams ?: return
        val w = screenSize(wm).first
        val gap = dp(6)
        val shadowRoom = dp(8)
        val orbLeft = ball.x + shadowRoom
        val orbRight = ball.x + ball.width - shadowRoom
        val onRight = ball.x + ball.width / 2 >= w / 2
        lp.gravity = Gravity.TOP or if (onRight) Gravity.END else Gravity.START
        lp.x = if (onRight) w - orbLeft + gap else orbRight + gap
        lp.y = ball.y + (ball.height - lp.height) / 2
        c.maxWidth = minOf(dp(240), w - ball.width - dp(32))
        runCatching { wm.updateViewLayout(c, lp) }
    }

    /** Create the screen-edge frame on first use; false when the system refuses the overlay. */
    private fun addBorder(): Boolean {
        val (w, h) = screenSize(wm)
        val lp = WindowManager.LayoutParams(w, h, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            if (Build.VERSION.SDK_INT >= 30) fitInsetsTypes = 0
            // Android 12+ passes touches through another app's overlay only when it is at most this opaque.
            if (Build.VERSION.SDK_INT >= 31) alpha = service.getSystemService(InputManager::class.java).maximumObscuringOpacityForTouch
        }
        val b = ControlBorder(service).apply { visibility = View.GONE }
        if (runCatching { wm.addView(b, lp) }.isFailure) return false
        border = b
        return true
    }

    /** The capsule follows one conversation ([AgentStatus.focus]); when it ends, its outcome shows for a moment. */
    private suspend fun followStatus() {
        var focused: String? = null
        store.status.map { AgentStatus.focus(it, focused) }.distinctUntilChanged().collectLatest { id ->
            val prev = focused
            focused = id
            if (prev != id) { cardWindow?.close(); arc?.close() }
            focusedSession = id
            if (id == null) {
                val prevLive = prev?.let { runCatching { store.state(it).value }.getOrNull() }
                focusedTitle = prevLive?.title
                val end = prev?.let { AgentStatus.of(store.state(it).value, false) as? CapsuleStatus.Ended }
                if (prev != null && end != null) { showCapsule(prev, end, null); delay(AgentStatus.ENDED_MS) }
                focusedTitle = null
                showCapsule(null, null, null)
                return@collectLatest
            }
            combine(store.state(id), agentScreen.displays.map { id in it }) { live, agent -> live to AgentStatus.of(live, agent) }
                .distinctUntilChanged()
                .map { (live, st) -> Triple(live.title, st, (st as? CapsuleStatus.Working)?.takeIf { it.background }?.let { backgroundApp(id) }) }
                .flowOn(Dispatchers.Default)
                .collect { (title, st, app) -> focusedTitle = title; showCapsule(id, st, app) }
        }
    }

    private fun backgroundApp(sessionId: String): String? =
        agentScreen.current(sessionId)?.let { d -> runCatching { DshAccessibilityService.instance?.packageOn(d) }.getOrNull() }?.let(agentScreen::label)

    private fun showCapsule(sessionId: String?, status: CapsuleStatus?, app: String?) {
        focusedStatus = status
        // Mika closes the shortcut arc when a task needs the user (or ends) so the card/pill is not covered.
        if (status == null || status is CapsuleStatus.NeedsYou || status is CapsuleStatus.Ended) arc?.close()
        (view)?.kind = when (status) {
            null -> CapsuleBallView.Kind.Idle
            is CapsuleStatus.Working -> CapsuleBallView.Kind.Working
            is CapsuleStatus.NeedsYou -> CapsuleBallView.Kind.Needs
            is CapsuleStatus.Ended -> when (status.end) {
                CapsuleStatus.End.Done -> CapsuleBallView.Kind.Done
                CapsuleStatus.End.Stopped -> CapsuleBallView.Kind.Stopped
                CapsuleStatus.End.Failed -> CapsuleBallView.Kind.Failed
            }
        }
        view?.contentDescription = status?.let { capsuleText(it, app) } ?: service.getString(R.string.app_name)
        val c = capsule ?: return
        capsuleSession = sessionId.takeIf { status != null }
        if (status != null) {
            c.text = capsuleText(status, app)
            c.contentDescription = c.text
            val tone = when (status) {
                is CapsuleStatus.NeedsYou -> COLOR_NEEDS_YOU
                is CapsuleStatus.Working -> COLOR_WORKING
                is CapsuleStatus.Ended -> when (status.end) {
                    CapsuleStatus.End.Done -> COLOR_DONE; CapsuleStatus.End.Stopped -> COLOR_STOPPED; CapsuleStatus.End.Failed -> COLOR_FAILED
                }
            }
            c.setTextColor(if (status is CapsuleStatus.NeedsYou) COLOR_NEEDS_YOU else 0xFFFFFFFF.toInt())
            val dot = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(tone)
                setSize(dp(8), dp(8))
            }
            c.setCompoundDrawablesRelativeWithIntrinsicBounds(dot, null, null, null)
            placeCapsule()
        } else {
            c.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, null, null)
        }
        render()
    }

    private fun capsuleText(s: CapsuleStatus, app: String?): String = when (s) {
        is CapsuleStatus.NeedsYou -> when (s.need) {
            CapsuleStatus.Need.Permission -> service.getString(R.string.status_needs_you, service.getString(R.string.status_permission))
            CapsuleStatus.Need.Approval -> s.detail?.let { service.getString(R.string.status_needs_you, service.getString(R.string.status_approve, service.getString(ToolPresentation.info(it).title))) }
            else -> s.detail?.takeIf { it.isNotBlank() }?.let { service.getString(R.string.status_needs_you, it.lineSequence().first()) }
        } ?: service.getString(R.string.ball_needs_you)
        is CapsuleStatus.Working -> {
            val step = s.step?.let(::stepText)
            when {
                s.background && app != null -> if (step != null) service.getString(R.string.status_background_step, app, step) else service.getString(R.string.status_background, app)
                else -> step ?: service.getString(R.string.status_thinking)
            }
        }
        is CapsuleStatus.Ended -> service.getString(when (s.end) {
            CapsuleStatus.End.Done -> R.string.turn_done; CapsuleStatus.End.Stopped -> R.string.turn_stopped; CapsuleStatus.End.Failed -> R.string.status_failed
        })
    }

    /** The conversation row's wording: tool title plus its one-line summary (点击 “提交订单”). */
    private fun stepText(t: Block.Tool): String {
        val title = service.getString(ToolPresentation.info(t.name).title)
        return ToolPresentation.summary(service, t)?.lineSequence()?.firstOrNull()?.takeIf { it.isNotBlank() }?.let { "$title $it" } ?: title
    }

    /** The border shows while a turn operates the user's own screen ([AgentStatus.borderUntil]). */
    private suspend fun followControl() {
        var onMain = emptyMap<Long, LiveCall>()
        val lastActed = HashMap<String, Long>()
        combine(hub.liveCalls, store.status, ::Pair).collectLatest { (calls, status) ->
            val now = SystemClock.elapsedRealtime()
            onMain.filterKeys { it !in calls }.values.filter { it.acts && it.sessionId.isNotEmpty() }
                .forEach { lastActed[it.sessionId.substringBefore('/')] = now }
            onMain = calls.filterValues { it.mainScreen }
            val roots = AgentStatus.roots(status)
            lastActed.keys.retainAll { roots[it] == RowStatus.Running }
            while (true) {
                val until = AgentStatus.borderUntil(calls.values, lastActed, status, SystemClock.elapsedRealtime())
                if (controlling != (until != null)) { controlling = until != null; render() }
                if (until == null || until == Long.MAX_VALUE) break
                delay(until - SystemClock.elapsedRealtime())
            }
        }
    }

    /**
     * Runs [capture] with every overlay hidden; waits until they have been hidden a frame's worth
     * (only when something was on screen; a capture joining one in progress waits out the same moment).
     */
    private suspend fun <T> hidingOverlays(capture: suspend () -> T): T {
        // withContext can be cancelled on its way back after the block ran: the count is undone whenever it was taken.
        var counted = false
        try {
            val wait = withContext(Dispatchers.Main.immediate) {
                if (shotHides++ == 0) hiddenAt = if (listOfNotNull(view, capsule, border).any { it.visibility == View.VISIBLE } || cardWindow?.isVisible() == true || arc?.isVisible() == true)
                    SystemClock.elapsedRealtime() else 0L
                counted = true
                render()
                if (hiddenAt == 0L) 0L else hiddenAt + SHOT_HIDE_MS - SystemClock.elapsedRealtime()
            }
            if (wait > 0) delay(wait)
            return capture()
        } finally {
            if (counted) withContext(NonCancellable + Dispatchers.Main.immediate) { shotHides--; render() }
        }
    }

    private fun show(waiting: String?, running: Boolean) {
        val v = view ?: return
        // The CapsuleBallView draws the working/needs/ended ring; followStatus owns its state.
        v.contentDescription = service.getString(when { waiting != null -> R.string.ball_needs_you; running -> R.string.ball_working; else -> R.string.app_name })
    }

    /** Captures the main screen (screenshot without the ball, plus its text) and opens the quick panel with it attached. */
    private fun sendScreen() {
        if (view == null) return
        scope.launch {
            if (!ScreenContext.captureScreen()) {
                Toast.makeText(service, R.string.ball_screen_needs_a11y, Toast.LENGTH_SHORT).show()
                return@launch open()
            }
            launch(
                Intent(service, QuickActivity::class.java).putExtra(QuickActivity.EXTRA_SCREEN, true),
                amStart(QUICK_ACTIVITY, QuickActivity.EXTRA_SCREEN to true),
            )
        }
    }

    /** Full window size (displayMetrics excludes insets on some devices, which pushed the ball half off-screen). */
    private fun screenSize(wm: WindowManager): Pair<Int, Int> =
        if (android.os.Build.VERSION.SDK_INT >= 30) wm.currentWindowMetrics.bounds.let { it.width() to it.height() }
        else android.util.DisplayMetrics().also { @Suppress("DEPRECATION") wm.defaultDisplay.getRealMetrics(it) }.let { it.widthPixels to it.heightPixels }

    fun onConfigurationChanged() {
        val v = view ?: return
        val lp = v.layoutParams as? WindowManager.LayoutParams ?: return
        val wm = service.getSystemService(WindowManager::class.java)
        val (w, h) = screenSize(wm)
        val margin = dp(4)
        lp.x = if (lp.x + lp.width / 2 < w / 2) margin else w - lp.width - margin
        lp.y = lp.y.coerceIn(0, (h - lp.height).coerceAtLeast(0))
        runCatching { wm.updateViewLayout(v, lp) }
        placeCapsule()
        border?.let { b -> (b.layoutParams as? WindowManager.LayoutParams)?.let { blp -> blp.width = w; blp.height = h; runCatching { wm.updateViewLayout(b, blp) } } }
        cardWindow?.onConfigurationChanged()
        if (arc?.isShowing == true) arc?.close()
    }

    /**
     * A tap on the ball/capsule (Mika logic): if a task needs the user, open its card; otherwise
     * fan out the shortcut arc. A tap while the card is up dismisses it; the arc is handled by the
     * arc window itself. If the arc cannot be shown, fall back to the quick panel.
     */
    private fun open() {
        if (cardWindow?.isShowing == true) { cardWindow?.close(); return }
        if (focusedStatus is CapsuleStatus.NeedsYou) {
            if (toggleCard(focusedSession ?: capsuleSession)) return
        }
        openArc()
    }

    /** Expand the Mika-style shortcut arc from the current ball position. */
    private fun openArc() {
        if (destroyed || inFront || !enabled) return
        val b = view?.layoutParams as? WindowManager.LayoutParams ?: return
        val (screenW, screenH) = screenSize(wm)
        val status = focusedStatus
        val items = ArrayList<FloatingBallArc.Item>()
        if (status != null) {
            val title = focusedTitle?.trim()?.takeIf { it.isNotEmpty() }
            val ended = status is CapsuleStatus.Ended
            val label = when {
                ended -> title?.let { service.getString(R.string.ball_arc_status_result, it) }
                    ?: service.getString(R.string.ball_arc_status_result_untitled)
                else -> title?.let { service.getString(R.string.ball_arc_status_progress, it) }
                    ?: service.getString(R.string.ball_arc_status_progress_untitled)
            }
            val icon = when (status) {
                is CapsuleStatus.Ended -> when (status.end) {
                    CapsuleStatus.End.Done -> R.drawable.dsw_check_circle_outline
                    CapsuleStatus.End.Failed -> R.drawable.dsw_warning_outline
                    CapsuleStatus.End.Stopped -> R.drawable.dsw_stop_fill
                }
                is CapsuleStatus.NeedsYou -> R.drawable.dsw_warning_outline
                is CapsuleStatus.Working -> R.drawable.dsw_sparkle
            }
            val tone = if (status is CapsuleStatus.Ended && status.end == CapsuleStatus.End.Done) FloatingBallArc.Tone.Done
            else FloatingBallArc.Tone.Status
            items += FloatingBallArc.Item(label, icon, tone) {
                closeArc()
                toggleCard(focusedSession ?: capsuleSession)
            }
        }
        items += FloatingBallArc.Item(service.getString(R.string.ball_arc_ask_screen), R.drawable.dsw_camera_outline, FloatingBallArc.Tone.Primary) {
            openAskScreen()
        }
        items += FloatingBallArc.Item(service.getString(R.string.ball_arc_talk), R.drawable.dsw_microphone_outline) { openVoice() }
        items += FloatingBallArc.Item(service.getString(R.string.ball_arc_type), R.drawable.dsw_keyboard_outline) {
            openMainComposer(MainActivity.COMPOSER_TYPE)
        }
        items += FloatingBallArc.Item(service.getString(R.string.ball_arc_new_chat), R.drawable.dsw_new_chat_outline) {
            openMainNewChat()
        }
        items += FloatingBallArc.Item(service.getString(R.string.ball_arc_hide), R.drawable.dsw_eye_off_outline, FloatingBallArc.Tone.Quiet) {
            scope.launch { runCatching { settings.setFloatingBall(false) } }
            Toast.makeText(service, R.string.ball_arc_hide_toast, Toast.LENGTH_LONG).show()
        }
        val sideRight = b.x + b.width / 2 >= screenW / 2
        val a = arc ?: FloatingBallArc(service, wm) { render() }.also { arc = it }
        if (a.show(items, sideRight, b.x + b.width / 2, b.y + b.height / 2, screenW, screenH)) {
            render()
        } else {
            go(TapTargets.ball(store.status.value, capsuleSession, QuickActivity.panelSession(service)))
        }
    }

    private fun closeArc() = arc?.close()

    /** Open the task card, or close it if that task's card is already up. */
    private fun toggleCard(id: String?): Boolean {
        if (id == null) return false
        val current = cardWindow
        if (current != null && current.isShowing && current.shownSession() == id) {
            current.close()
            return true
        }
        val c = current ?: FloatingBallCard(
            service, wm, store, agentScreen, scope,
            statusText = { status, app -> capsuleText(status, app) },
            openSession = { sid -> go(TapTarget.Conversation(sid)) },
        ).also { cardWindow = it }
        if (!c.show(id)) return false
        render()
        return true
    }

    private fun go(target: TapTarget) {
        val session = when (target) {
            is TapTarget.Conversation -> target.sessionId
            is TapTarget.Panel -> target.sessionId
        }
        val isConversation = target is TapTarget.Conversation
        val intent = if (isConversation) {
            Intent(service, MainActivity::class.java).putExtra(MainActivity.EXTRA_SESSION, session)
        } else {
            Intent(service, QuickActivity::class.java).apply { session?.let { putExtra(QuickActivity.EXTRA_SESSION, it) } }
        }
        val command = if (isConversation) {
            amStart(MAIN_ACTIVITY, MainActivity.EXTRA_SESSION to (session ?: return))
        } else {
            amStart(QUICK_ACTIVITY, *listOfNotNull(session?.let { QuickActivity.EXTRA_SESSION to it }).toTypedArray())
        }
        launch(intent, command)
    }

    private fun openVoice() = openMainComposer(MainActivity.COMPOSER_VOICE)

    private fun openMainNewChat() = launch(
        Intent(service, MainActivity::class.java).putExtra(MainActivity.EXTRA_NEW_SESSION, true),
        amStart(MAIN_ACTIVITY, MainActivity.EXTRA_NEW_SESSION to true),
    )

    /** Talk/Type open DSH itself on a fresh chat, with the voice listener or keyboard ready. */
    private fun openMainComposer(mode: String) = launch(
        Intent(service, MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_NEW_SESSION, true)
            .putExtra(MainActivity.EXTRA_COMPOSER, mode),
        amStart(MAIN_ACTIVITY, MainActivity.EXTRA_NEW_SESSION to true, MainActivity.EXTRA_COMPOSER to mode),
    )

    /**
     * Mika's "Ask about this screen", mapped to DSH's own model: move the app the user is looking
     * at onto a fresh conversation's agent virtual screen, bring DSH forward on that conversation
     * (the PiP then shows the app), and focus the composer for the question. If the current screen
     * has no movable app (home, DSH, a system page), open a fresh chat and say so.
     */
    private fun openAskScreen() {
        scope.launch {
            // "Ask about this screen" moves the app the user is looking at into a NEW conversation.
            // Doing that while another conversation is running/waiting is how 42c and 7f15 ended up
            // fighting over 欢乐斗地主 (2026-12-15): 42c was still running when Ask made 7f15 and took
            // the game. Do not move the app or create a competing session; bring the active one
            // forward so the user can stop/answer it, then ask again.
            AgentStatus.activeAskConflict(store.status.value)?.let { active ->
                Toast.makeText(service, R.string.ball_arc_ask_busy, Toast.LENGTH_LONG).show()
                launch(
                    Intent(service, MainActivity::class.java).putExtra(MainActivity.EXTRA_SESSION, active),
                    amStart(MAIN_ACTIVITY, MainActivity.EXTRA_SESSION to active),
                )
                return@launch
            }
            val id = store.newSessionId()
            val result = runCatching { agentScreen.takeUserApp(id) }.getOrNull()
            when (result) {
                is AgentScreen.TakeUserAppResult.Moved, is AgentScreen.TakeUserAppResult.Relaunched -> {
                    launch(
                        Intent(service, MainActivity::class.java)
                            .putExtra(MainActivity.EXTRA_SESSION, id)
                            .putExtra(MainActivity.EXTRA_COMPOSER, MainActivity.COMPOSER_TYPE),
                        amStart(MAIN_ACTIVITY, MainActivity.EXTRA_SESSION to id, MainActivity.EXTRA_COMPOSER to MainActivity.COMPOSER_TYPE),
                    )
                }
                else -> {
                    runCatching { agentScreen.release(id) }
                    Toast.makeText(service, R.string.ball_arc_ask_no_app, Toast.LENGTH_LONG).show()
                    openMainComposer(MainActivity.COMPOSER_TYPE)
                }
            }
        }
    }

    /**
     * Start an activity from a floating overlay. HyperOS (seen on Xiaomi Android 17) aborts even the
     * PendingIntent background-start path with "Abort background activity starts from <uid>", so the
     * shortcuts would silently do nothing. When a shell channel is ready (Shizuku or paired ADB), use
     * uid 2000 `am start`; fall back to [ActivityStarts] when no shell is available.
     */
    private fun launch(intent: Intent, command: String) {
        scope.launch {
            val started = withContext(Dispatchers.IO) {
                runCatching {
                    if (!shell.available()) return@runCatching false
                    val result = shell.exec(command)
                    if (result.code != 0) Log.w(TAG, "shell am start failed (code=${result.code}): ${result.output.take(200)}")
                    result.code == 0
                }.getOrElse { Log.w(TAG, "shell am start failed", it); false }
            }
            if (!started) ActivityStarts.start(service, intent)
        }
    }

    private fun amStart(component: String, vararg extras: Pair<String, Any>): String = buildString {
        append("am start -n ").append(component)
        extras.forEach { (key, value) ->
            if (value is Boolean) append(" --ez ").append(key).append(' ').append(value)
            else append(" --es ").append(key).append(' ').append(shellQuote(value.toString()))
        }
    }

    private fun shellQuote(value: String): String = "'" + value.replace("'", "'\\''") + "'"

    fun stop() {
        destroyed = true
        if (active === this) active = null
        cardWindow?.close(); cardWindow = null
        arc?.close(); arc = null
        singleTapCb?.let { view?.removeCallbacks(it) }; singleTapCb = null
        longPressCb?.let { view?.removeCallbacks(it) }; longPressCb = null
        scope.cancel()
        borderPulse?.cancel(); borderPulse = null
        ProcessLifecycleOwner.get().lifecycle.removeObserver(appInFront)
        val wm = service.getSystemService(WindowManager::class.java)
        listOfNotNull(view, capsule, border).forEach { runCatching { wm.removeView(it) } }
        view = null; capsule = null; border = null
        started = false
    }

    /** Thin glowing frame along the screen edges; draws only, never takes input or accessibility focus. */
    private class ControlBorder(context: Context) : View(context) {
        private val density = resources.displayMetrics.density
        private val glow = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE; strokeWidth = 10 * density; color = COLOR_WORKING; alpha = 120
            maskFilter = BlurMaskFilter(6 * density, BlurMaskFilter.Blur.NORMAL)
        }
        private val line = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 3 * density; color = COLOR_WORKING }

        init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS }

        override fun onDraw(canvas: Canvas) {
            // Follow the display's rounded corners where the system reports them (Android 12+).
            val r = (if (Build.VERSION.SDK_INT >= 31) rootWindowInsets?.getRoundedCorner(RoundedCorner.POSITION_TOP_LEFT)?.radius?.toFloat() else null)
                ?: (16 * density)
            val i = line.strokeWidth / 2
            canvas.drawRoundRect(i, i, width - i, height - i, r, r, glow)
            canvas.drawRoundRect(i, i, width - i, height - i, r, r, line)
        }
    }

    companion object {
        private const val TAG = "FloatingBall"
        private const val MAIN_ACTIVITY = "io.github.jackwener.dsh/.MainActivity"
        private const val QUICK_ACTIVITY = "io.github.jackwener.dsh/.feature.quick.QuickActivity"
        private const val SHOT_HIDE_MS = 120L
        private const val CAPSULE_FILL = 0xE60F1115.toInt()
        private const val COLOR_WORKING = 0xFF4176E6.toInt()
        private const val COLOR_NEEDS_YOU = 0xFFF59E0B.toInt()
        private const val COLOR_DONE = 0xFF22C55E.toInt()
        private const val COLOR_STOPPED = 0xFF9CA3AF.toInt()
        private const val COLOR_FAILED = 0xFFEF4444.toInt()

        /** The connected accessibility host's controller (cleared in onDestroy). */
        @SuppressLint("StaticFieldLeak")
        @Volatile private var active: FloatingBallController? = null

        /** Runs [capture] (a picture of the user's screen) with the ball, capsule and border hidden. */
        suspend fun <T> withoutOverlays(capture: suspend () -> T): T {
            val s = active ?: return capture()
            return s.hidingOverlays(capture)
        }

    }
}

/** Dependencies the accessibility service pulls from Hilt without being an @AndroidEntryPoint. */
@EntryPoint
@InstallIn(SingletonComponent::class)
interface BallDependencies {
    fun sessionStore(): SessionStore
    fun settings(): SettingsRepository
    fun capabilityHub(): CapabilityHub
    fun agentScreen(): AgentScreen
    fun deviceShell(): DeviceShell
}
