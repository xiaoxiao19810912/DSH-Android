package io.github.jackwener.dsh.service

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import io.github.jackwener.dsh.R
import io.github.jackwener.dsh.core.capability.AgentScreen
import io.github.jackwener.dsh.core.session.ApprovalOutcome
import io.github.jackwener.dsh.core.session.PendingApproval
import io.github.jackwener.dsh.core.session.PendingPermission
import io.github.jackwener.dsh.core.session.PendingQuestion
import io.github.jackwener.dsh.core.session.PendingTakeover
import io.github.jackwener.dsh.core.session.SessionLive
import io.github.jackwener.dsh.core.session.SessionStore
import io.github.jackwener.dsh.core.session.TakeoverAnswer
import io.github.jackwener.dsh.feature.conversation.ToolPresentation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Mika-style accessibility capsule card (adapted from Mika-dev's CapsuleCardContent/CardActions).
 *
 * The capsule's text is only the glance; tapping the capsule or the ball opens this card. It shows
 * the focused task's state, a live screen preview where useful, and the actions DSH already has:
 * takeover, approval, question options, permission hand-off, stop and open conversation. Card
 * buttons call the same SessionStore methods as the conversation cards, so there is no third set
 * of semantics. DSH-specific question free-text/permission prompts still open the conversation.
 *
 * All views are created in the accessibility service process and added with
 * TYPE_ACCESSIBILITY_OVERLAY by the caller's WindowManager; no foreground service is involved.
 */
internal class FloatingBallCard(
    private val service: AccessibilityService,
    private val wm: WindowManager,
    private val store: SessionStore,
    private val agentScreen: AgentScreen,
    private val scope: CoroutineScope,
    private val statusText: (CapsuleStatus, String?) -> String,
    private val openSession: (String) -> Unit,
) {
    private var card: CardScrollView? = null
    private var content: LinearLayout? = null
    private var params: WindowManager.LayoutParams? = null
    private var sessionId: String? = null
    private var lastSnapshot: Snapshot? = null
    private var stateJob: Job? = null
    private var previewJob: Job? = null
    private var preview: ImageView? = null
    private var frame: Bitmap? = null
    private var questionKey: String? = null
    private var questionPage = 0
    private val selected = HashMap<String, MutableSet<String>>()

    val isShowing: Boolean get() = card != null
    fun isVisible(): Boolean = card?.visibility == View.VISIBLE
    fun shownSession(): String? = sessionId

    /** Open the card for [id]; false when there is nothing to show (the capsule falls back). */
    fun show(id: String): Boolean {
        if (sessionId == id && card != null) return true
        close()
        sessionId = id
        questionKey = null
        questionPage = 0
        selected.clear()
        frame?.recycle(); frame = null
        val scroll = CardScrollView(service, cardMaxHeight()).apply {
            isFillViewport = false
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(CARD_BG)
                setStroke(dp(1), CARD_STROKE)
            }
        }
        val body = LinearLayout(service).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(10), dp(14), dp(12))
        }
        scroll.addView(body, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT))
        val lp = WindowManager.LayoutParams(
            dp(320), WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            android.graphics.PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(64)
            title = "dsh-capsule-card-$id"
        }
        if (runCatching { wm.addView(scroll, lp) }.isFailure) {
            sessionId = null
            return false
        }
        card = scroll
        content = body
        params = lp
        stateJob = scope.launch {
            store.state(id)
                .map { s -> snapshot(id, s) }
                .distinctUntilChanged()
                .collect { s ->
                    if (sessionId == id) {
                        lastSnapshot = s
                        render(id, s)
                    }
                }
        }
        previewJob = scope.launch {
            while (isActive && sessionId == id) {
                val s = lastSnapshot
                val pv = preview
                if (s?.displayId != null && pv != null && card?.visibility == View.VISIBLE) {
                    val jpeg = agentScreen.frame(s.displayId, 360)
                    if (jpeg != null) {
                        val bmp = withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size) }
                        if (bmp != null && sessionId == id) {
                            val old = frame
                            frame = bmp
                            pv.setImageBitmap(bmp)
                            old?.recycle()
                        }
                    }
                }
                delay(500)
            }
        }
        return true
    }

    fun setVisible(visible: Boolean) {
        card?.visibility = if (visible) View.VISIBLE else View.GONE
    }

    fun close() {
        stateJob?.cancel(); stateJob = null
        previewJob?.cancel(); previewJob = null
        card?.let { runCatching { wm.removeViewImmediate(it) } }
        card = null
        content = null
        params = null
        sessionId = null
        lastSnapshot = null
        preview = null
        questionKey = null
        questionPage = 0
        selected.clear()
        frame?.recycle()
        frame = null
    }

    fun onConfigurationChanged() {
        val c = card ?: return
        val p = params ?: return
        p.y = dp(64)
        p.width = dp(320)
        runCatching { wm.updateViewLayout(c, p) }
    }

    private data class Snapshot(
        val title: String,
        val takeover: PendingTakeover?,
        val approval: PendingApproval?,
        val question: PendingQuestion?,
        val permission: PendingPermission?,
        val status: CapsuleStatus?,
        val running: Boolean,
        val displayId: Int?,
    )

    private fun snapshot(id: String, live: SessionLive): Snapshot {
        val display = agentScreen.current(id)
        return Snapshot(live.title, live.takeover, live.approval, live.question, live.permission,
            AgentStatus.of(live, display != null), live.running, display)
    }

    private fun render(id: String, s: Snapshot) {
        val root = content ?: return
        root.removeAllViews()
        preview = null
        // The preview is useful while a screen task is running or waiting for takeover, not on
        // question/permission cards where the extra height would hide the controls.
        val showPreview = s.displayId != null && (s.takeover != null ||
            (s.approval == null && s.question == null && s.permission == null))
        val title = when {
            s.takeover != null -> service.getString(R.string.takeover_title)
            s.approval != null -> service.getString(R.string.waiting_approval)
            s.question != null -> service.getString(R.string.notif_question_title)
            s.permission != null -> service.getString(R.string.perm_card_strip)
            s.status is CapsuleStatus.Working -> service.getString(R.string.ball_working)
            s.status is CapsuleStatus.NeedsYou -> service.getString(R.string.takeover_title)
            s.status is CapsuleStatus.Ended -> statusText(s.status, appOf(s.displayId))
            else -> service.getString(R.string.app_name)
        }
        root.addView(header(title))
        if (showPreview) {
            val iv = ImageView(service).apply {
                setBackgroundColor(Color.BLACK)
                scaleType = ImageView.ScaleType.FIT_CENTER
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(180)).apply {
                    topMargin = dp(8); bottomMargin = dp(4)
                }
            }
            frame?.let { iv.setImageBitmap(it) }
            root.addView(iv)
            preview = iv
        }
        when {
            s.takeover != null -> renderTakeover(root, s.takeover)
            s.approval != null -> renderApproval(root, s.approval)
            s.question != null -> renderQuestion(id, root, s)
            s.permission != null -> renderPermission(root, s.permission, id)
            else -> renderStatus(id, root, s)
        }
        val c = card ?: return
        val lp = params ?: return
        runCatching { wm.updateViewLayout(c, lp) }
    }

    private fun header(title: String): View = LinearLayout(service).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        addView(TextView(service).apply {
            text = title
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(typeface, Typeface.BOLD)
            maxLines = 2
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        addView(ImageView(service).apply {
            setImageResource(R.drawable.dsw_close_outline)
            setColorFilter(Color.WHITE)
            contentDescription = service.getString(R.string.close)
            setPadding(dp(6), dp(6), dp(2), dp(6))
            layoutParams = LinearLayout.LayoutParams(dp(34), dp(34))
            setOnClickListener { close() }
        })
    }

    private fun renderTakeover(root: LinearLayout, p: PendingTakeover) {
        val body = p.reason.trim()
        val stage = service.getString(if (p.stage == PendingTakeover.Stage.HandedOver) R.string.takeover_moved else R.string.takeover_here)
        root.addView(text(listOf(body, stage).filter { it.isNotBlank() }.joinToString("\n"), 14f, 0xFFE6E8EC.toInt()))
        root.addView(actions(if (p.stage == PendingTakeover.Stage.Asking) listOf(
            Action(service.getString(R.string.takeover_skip), false) { answerTakeover(p, TakeoverAnswer.Skip) },
            Action(service.getString(R.string.takeover_start), true) { answerTakeover(p, TakeoverAnswer.Start) },
        ) else listOf(
            Action(service.getString(R.string.takeover_abort), false) { answerTakeover(p, TakeoverAnswer.Abort) },
            Action(service.getString(R.string.takeover_handled), true) { answerTakeover(p, TakeoverAnswer.Handled) },
            Action(service.getString(R.string.takeover_done_by_user), false) { answerTakeover(p, TakeoverAnswer.DoneByUser) },
        )))
    }

    private fun renderApproval(root: LinearLayout, a: PendingApproval) {
        val tool = service.getString(ToolPresentation.info(a.toolName).title)
        val body = buildString {
            append(service.getString(R.string.approval_headline, tool))
            a.reason?.takeIf { it.isNotBlank() }?.let { append("\n").append(it) }
            if (a.risk == io.github.jackwener.dsh.core.model.Risk.dangerous) append("\n").append(service.getString(R.string.approval_dangerous_note))
        }
        root.addView(text(body, 14f, 0xFFE6E8EC.toInt()))
        val list = mutableListOf(
            Action(service.getString(R.string.reject), false) { answerApproval(a, ApprovalOutcome.Reject) },
            Action(service.getString(R.string.allow_once), !a.canAlwaysAllow) { answerApproval(a, ApprovalOutcome.AllowOnce) },
        )
        if (a.canAlwaysAllow) list += Action(service.getString(R.string.always_allow), true) { answerApproval(a, ApprovalOutcome.AllowSession) }
        root.addView(actions(list))
    }

    private fun renderQuestion(id: String, root: LinearLayout, s: Snapshot) {
        val q = s.question ?: return
        if (questionKey != q.requestKey) {
            questionKey = q.requestKey
            questionPage = 0
            selected.clear()
        }
        val page = questionPage.coerceIn(0, (q.questions.size - 1).coerceAtLeast(0))
        val question = q.questions.getOrNull(page) ?: run {
            root.addView(actions(listOf(Action(service.getString(R.string.open_session), true) { openSessionAndClose(id) })))
            return
        }
        root.addView(text(listOfNotNull(question.header, question.text, question.detail).joinToString("\n"), 14f, 0xFFE6E8EC.toInt()))
        if (question.options.isEmpty()) {
            root.addView(text(service.getString(R.string.q_custom), 12f, 0xFF8F96A3.toInt()))
            root.addView(actions(listOf(
                Action(service.getString(R.string.skip), false) { skipQuestions(id, q) },
                Action(service.getString(R.string.open_session), true) { openSessionAndClose(id) },
            )))
            return
        }
        question.options.forEach { option ->
            val set = selected.getOrPut(question.id) { mutableSetOf() }
            val on = option.label in set
            val tv = TextView(service).apply {
                text = option.label
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(12), dp(10), dp(12), dp(10))
                isClickable = true
                background = buttonBackground(on)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(6)
                }
                setOnClickListener {
                    if (question.multi) { if (on) set.remove(option.label) else set.add(option.label) }
                    else { set.clear(); set.add(option.label) }
                    lastSnapshot?.let { render(id, it) }
                }
            }
            root.addView(tv)
        }
        val pageRow = LinearLayout(service).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(8), 0, 0)
        }
        if (q.questions.size > 1) {
            if (page > 0) pageRow.addView(smallButton(service.getString(R.string.prev_question)) { questionPage = page - 1; render(id, s) })
            pageRow.addView(text("${page + 1} / ${q.questions.size}", 12f, 0xFF8F96A3.toInt(), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)))
        }
        root.addView(pageRow)
        val last = page == q.questions.lastIndex
        root.addView(actions(listOf(
            Action(service.getString(R.string.skip), false) { skipQuestions(id, q) },
            Action(service.getString(R.string.open_session), false) { openSessionAndClose(id) },
            Action(service.getString(if (last) R.string.submit else R.string.next), true) { submitQuestion(id, q) },
        )))
    }

    private fun renderPermission(root: LinearLayout, p: PendingPermission, id: String) {
        root.addView(text(p.what, 14f, 0xFFE6E8EC.toInt()))
        root.addView(actions(listOf(
            Action(service.getString(R.string.reject), false) { store.answerPermission(p.requestKey, false); close() },
            Action(service.getString(R.string.open_session), true) { openSessionAndClose(id) },
        )))
    }

    private fun renderStatus(id: String, root: LinearLayout, s: Snapshot) {
        val status = s.status
        val app = appOf(s.displayId)
        if (status != null) root.addView(text(statusText(status, app), 14f, 0xFFE6E8EC.toInt()))
        val buttons = mutableListOf<Action>()
        if (s.running) buttons += Action(service.getString(R.string.stop_generating), false) {
            scope.launch { runCatching { store.stop(id) } }
        }
        buttons += Action(service.getString(R.string.open_session), true) { openSessionAndClose(id) }
        root.addView(actions(buttons))
    }

    private fun appOf(displayId: Int?): String? = displayId?.let { id ->
        DshAccessibilityService.instance?.packageOn(id)?.let(agentScreen::label)
    }

    private fun openSessionAndClose(id: String) {
        close()
        openSession(id)
    }

    private fun answerTakeover(p: PendingTakeover, answer: TakeoverAnswer) {
        store.answerTakeover(p.requestKey, answer)
        close()
    }

    private fun answerApproval(a: PendingApproval, outcome: ApprovalOutcome) {
        store.answerApproval(a.requestKey, outcome)
        close()
    }

    private fun submitQuestion(id: String, q: PendingQuestion) {
        val current = q.questions.getOrNull(questionPage) ?: return
        if (selected[current.id].isNullOrEmpty()) {
            Toast.makeText(service, R.string.q_invalid, Toast.LENGTH_SHORT).show()
            return
        }
        if (questionPage < q.questions.lastIndex) {
            questionPage++
            lastSnapshot?.let { render(id, it) }
            return
        }
        val answers = q.questions.associate { it.id to ((selected[it.id]?.toList() ?: emptyList()) to null) }
        store.answerQuestion(q.requestKey, answers)
        close()
    }

    private fun skipQuestions(id: String, q: PendingQuestion) {
        store.answerQuestion(q.requestKey, q.questions.associate { it.id to (emptyList<String>() to null) })
        close()
    }

    private inner class Action(val label: String, val primary: Boolean, val onClick: () -> Unit)

    private fun actions(buttons: List<Action>): View {
        val rows = LinearLayout(service).apply { orientation = LinearLayout.VERTICAL }
        buttons.chunked(3).forEach { chunk ->
            val row = LinearLayout(service).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) }
            }
            chunk.forEach { b ->
                row.addView(TextView(service).apply {
                    text = b.label
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    gravity = Gravity.CENTER
                    maxLines = 2
                    setPadding(dp(6), dp(8), dp(6), dp(8))
                    isClickable = true
                    background = buttonBackground(b.primary)
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
                    setOnClickListener { b.onClick() }
                })
            }
            rows.addView(row)
        }
        return rows
    }

    private fun smallButton(label: String, onClick: () -> Unit): TextView = TextView(service).apply {
        text = label
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        setPadding(dp(8), dp(6), dp(8), dp(6))
        isClickable = true
        background = buttonBackground(false)
        setOnClickListener { onClick() }
    }

    private fun text(value: String, size: Float, color: Int, lp: LinearLayout.LayoutParams? = null): TextView =
        TextView(service).apply {
            text = value
            setTextColor(color)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
            setLineSpacing(dp(2).toFloat(), 1f)
            layoutParams = lp ?: LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }

    private fun buttonBackground(primary: Boolean) = GradientDrawable().apply {
        cornerRadius = dp(10).toFloat()
        setColor(if (primary) PRIMARY_BG else BUTTON_BG)
        setStroke(dp(1), if (primary) PRIMARY_BG else CARD_STROKE)
    }

    private fun dp(v: Int): Int = (v * service.resources.displayMetrics.density).toInt()

    private fun cardMaxHeight(): Int =
        minOf(dp(520), (service.resources.displayMetrics.heightPixels - dp(160)).coerceAtLeast(dp(240)))

    /**
     * A ScrollView with a capped height: the card grows with its content until it would cover the
     * screen, then scrolls. WindowManager's WRAP_CONTENT alone has no maximum.
     */
    private class CardScrollView(context: AccessibilityService, private val maxHeight: Int) : ScrollView(context) {
        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(maxHeight, MeasureSpec.AT_MOST))
        }
    }

    private companion object {
        const val CARD_BG = 0xFF0F1115.toInt()
        const val CARD_STROKE = 0x33FFFFFF
        const val BUTTON_BG = 0x332A2D35
        const val PRIMARY_BG = 0xFF4176E6.toInt()
    }
}
