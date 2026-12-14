package io.github.jackwener.dsh.feature.conversation

import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import io.github.jackwener.dsh.R
import io.github.jackwener.dsh.core.capability.AgentScreen
import io.github.jackwener.dsh.core.designsystem.DIcon
import io.github.jackwener.dsh.core.designsystem.DInput
import io.github.jackwener.dsh.core.designsystem.Dsh
import io.github.jackwener.dsh.core.designsystem.DshType
import io.github.jackwener.dsh.core.designsystem.IconBtn
import io.github.jackwener.dsh.core.designsystem.Radius
import io.github.jackwener.dsh.core.designsystem.Spinner
import io.github.jackwener.dsh.core.designsystem.hairline
import io.github.jackwener.dsh.core.designsystem.pressable
import io.github.jackwener.dsh.core.screen.ScreenControl
import io.github.jackwener.dsh.feature.voice.VoiceInput
import io.github.jackwener.dsh.feature.voice.VoiceStrip
import io.github.jackwener.dsh.feature.voice.rememberVoiceInput
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Mika's in-conversation virtual-screen PiP (adapted from AgentPip):
 *
 * - live frames of the conversation's virtual display, freely resizable, draggable and collapsible;
 * - when the agent is operating (Auto / Requesting), pressing anywhere that is not a control and
 *   dragging moves the window; in Manual the preview streams touches to the virtual screen and the
 *   title/status areas still move the window;
 * - the resize grip under the window (and the enlarge button in the header) changes the width;
 *   height follows the frame aspect ratio, and the choice is remembered across sessions/processes;
 * - "申请控制" is the only way into user control (ManualControl);
 * - once control is held, touches, Back, text and voice are enabled. Typed text goes to the
 *   focused field of the virtual screen, never to the chat composer;
 * - leaving control (继续) releases the model's screen tools again.
 *
 * The PiP never moves an app to or from the main screen: that remains take_user_app /
 * present_to_user and the takeover card, exactly like Mika.
 */
@Composable
fun AgentPip(vm: HomeViewModel, displayId: Int, control: ScreenControl.State, modifier: Modifier = Modifier) {
    val c = Dsh.colors
    val density = LocalDensity.current
    val context = LocalContext.current
    val frame = rememberAgentFrame(vm, displayId, PIP_FRAME_WIDTH)
    val manual = control.mode == ScreenControl.Mode.Manual
    val aspect = if (frame != null) AgentPipSizing.aspectOf(frame.width, frame.height) else AgentPipSizing.DEFAULT_ASPECT
    val scope = rememberCoroutineScope()
    // The Manual action labels are measured (not guessed) so English/Russian and large fonts switch
    // to icon-only buttons before they would clip.
    val measurer = rememberTextMeasurer()
    val typeLabel = stringResource(R.string.agent_pip_type)
    val backLabel = stringResource(R.string.agent_pip_back)
    val typeLabelW = remember(typeLabel, measurer, density) {
        with(density) { measurer.measure(typeLabel, style = DshType.xxs12m, maxLines = 1, softWrap = false).size.width.toDp().value }
    }
    val backLabelW = remember(backLabel, measurer, density) {
        with(density) { measurer.measure(backLabel, style = DshType.xxs12m, maxLines = 1, softWrap = false).size.width.toDp().value }
    }

    // The size is a global user preference (displayId changes every time); collapsed/drag position
    // stay per display like before.
    var collapsed by rememberSaveable(displayId) { mutableStateOf(false) }
    var widthDp by rememberSaveable(displayId) { mutableStateOf(AgentPipPrefs.read(context).widthDp) }
    var maximized by rememberSaveable(displayId) { mutableStateOf(AgentPipPrefs.read(context).maximized) }
    var pipSize by remember { mutableStateOf(IntSize.Zero) }
    var collapsedSize by remember { mutableStateOf(IntSize.Zero) }
    var drag by remember(displayId) { mutableStateOf(Offset.Zero) }
    var text by rememberSaveable(displayId) { mutableStateOf("") }
    var outcome by remember(displayId) { mutableStateOf<AgentScreen.InputOutcome?>(null) }

    // Measured non-preview heights (dp) feed the fit, so controls/input never overflow the area.
    var headerDp by remember { mutableStateOf(0f) }
    var statusDp by remember { mutableStateOf(0f) }
    var handleDp by remember { mutableStateOf(0f) }
    var manualDp by remember { mutableStateOf(0f) }

    // A private composer keeps DSH's proven voice recognizer (on-device/service/cloud) away from
    // the conversation draft. The final utterance fills our field; nothing is sent to chat.
    val voiceComposer = remember(displayId) { ComposerState() }
    val voice = rememberVoiceInput(voiceComposer) {
        text = voiceComposer.text
        voiceComposer.clear()
    }
    LaunchedEffect(manual) { if (!manual) voice.cancel() }

    fun resetSize() {
        widthDp = AgentPipSizing.DEFAULT_WIDTH_DP
        maximized = false
        AgentPipPrefs.write(context, widthDp, false)
        Toast.makeText(context, R.string.agent_pip_resize_reset_done, Toast.LENGTH_SHORT).show()
    }

    BoxWithConstraints(modifier.fillMaxSize()) {
        val parentW = with(density) { maxWidth.toPx() }
        val parentH = with(density) { maxHeight.toPx() }
        val parentWDp = maxWidth.value
        val parentHDp = maxHeight.value
        val ratio = AgentPipSizing.clampAspect(aspect)
        val chrome = AgentPipSizing.chromeHeight(headerDp, statusDp, handleDp, manualDp, manual)
        val pip = AgentPipSizing.layout(widthDp, maximized, ratio, parentWDp, parentHDp, chrome)
        val dragSize = if (collapsed) collapsedSize else pipSize

        fun clamp(o: Offset, s: IntSize): Offset {
            val p = AgentPipSizing.clampPosition(AgentPipSizing.Position(o.x, o.y), s.width.toFloat(), s.height.toFloat(), parentW, parentH)
            return Offset(p.x, p.y)
        }
        LaunchedEffect(parentW, parentH, dragSize) { drag = clamp(drag, dragSize) }

        /**
         * Window drag. `requireUnconsumed = true` means the window only starts moving from areas no
         * child claimed: title, preview (when not injecting), status label and padding. Buttons
         * (collapse, enlarge, control toggle, text field, voice, back, resize grip) and the Manual
         * preview consume their own down, so a click never turns into a drag or vice versa. The
         * collapsed chip is a single control, so its whole surface both drags and taps.
         */
        fun dragModifier(window: IntSize, requireUnconsumed: Boolean): Modifier = Modifier.pointerInput(parentW, parentH, window, requireUnconsumed) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = requireUnconsumed)
                val start = drag
                var total = Offset.Zero
                var dragging = false
                while (true) {
                    val event = awaitPointerEvent()
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) break
                    total += change.positionChange()
                    if (!dragging && total.getDistance() > viewConfiguration.touchSlop) dragging = true
                    if (dragging) {
                        change.consume()
                        drag = clamp(start + total, window)
                    }
                }
            }
        }

        // Latest sizing inputs for the resize gesture: the handle must not restart mid-drag when
        // the width change re-wraps the status text (which changes the measured chrome and fit).
        val liveAspect = rememberUpdatedState(ratio)
        val liveParentWDp = rememberUpdatedState(parentWDp)
        val liveParentHDp = rememberUpdatedState(parentHDp)
        val liveChrome = rememberUpdatedState(chrome)
        val liveWidth = rememberUpdatedState(pip.widthDp)
        val liveMaxWidth = rememberUpdatedState(pip.maxWidthDp)

        /**
         * Bottom resize grip: drag to resize (width-driven, height follows the frame aspect),
         * long-press to restore the default width. It consumes its down, so the window-drag above
         * never steals it.
         */
        val resizeModifier = Modifier.pointerInput(Unit) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                down.consume()
                val startWidth = liveWidth.value
                val startPreferred = widthDp
                val startUptime = down.uptimeMillis
                var lastUptime = startUptime
                var total = Offset.Zero
                var moved = false
                try {
                    while (true) {
                        val event = awaitPointerEvent()
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        lastUptime = change.uptimeMillis
                        total += change.positionChange()
                        if (!moved && total.getDistance() > viewConfiguration.touchSlop) {
                            moved = true
                        }
                        if (moved) {
                            change.consume()
                            val target = AgentPipSizing.resizedToFit(
                                startWidthDp = startWidth,
                                dxPx = total.x,
                                dyPx = total.y,
                                aspect = liveAspect.value,
                                density = density.density,
                                availableWidthDp = liveParentWDp.value,
                                availableHeightDp = liveParentHDp.value,
                                chromeDp = liveChrome.value,
                            )
                            // Dragging all the way to the fit maximum turns the window into the
                            // persistent "maximized" state, so the header's restore toggle brings
                            // back the preferred width instead of treating the max as the preference.
                            if (AgentPipSizing.atMaxWidth(target, liveMaxWidth.value)) {
                                maximized = true
                                widthDp = startPreferred
                            } else {
                                maximized = false
                                widthDp = target
                            }
                        }
                        if (!change.pressed) break
                    }
                } finally {
                    if (moved) AgentPipPrefs.write(context, widthDp, maximized)
                }
                if (!moved && lastUptime - startUptime >= viewConfiguration.longPressTimeoutMillis) resetSize()
            }
        }

        fun toggleExpanded() {
            if (maximized) {
                maximized = false
                widthDp = AgentPipSizing.restoredWidth(widthDp, pip.maxWidthDp)
            } else {
                maximized = true
            }
            AgentPipPrefs.write(context, widthDp, maximized)
        }

        if (collapsed) {
            Box(Modifier.align(Alignment.TopEnd).offset { IntOffset(drag.x.roundToInt(), drag.y.roundToInt()) }
                .size(44.dp).onSizeChanged { collapsedSize = it }.clip(CircleShape).background(c.bgModule).hairline(CircleShape, c.borderL2)
                .then(dragModifier(collapsedSize, requireUnconsumed = false)).pressable({ collapsed = false }, CircleShape), contentAlignment = Alignment.Center) {
                DIcon(R.drawable.dsw_fullscreen_outline, size = 18.dp, tint = if (manual) c.business else c.labelPrimary,
                    contentDescription = stringResource(R.string.agent_pip_expand))
            }
            return@BoxWithConstraints
        }

        Column(Modifier.align(Alignment.TopEnd).offset { IntOffset(drag.x.roundToInt(), drag.y.roundToInt()) }
            .width(pip.widthDp.dp).onSizeChanged { pipSize = it }.clip(Radius.lg).background(c.bgModule)
            .hairline(Radius.lg, c.borderL2).then(dragModifier(pipSize, requireUnconsumed = true))) {
            Row(Modifier.fillMaxWidth().height(40.dp).onSizeChanged { headerDp = it.height / density.density }
                .padding(start = 8.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                DIcon(R.drawable.dsw_chevrons_up_down_outline, size = 14.dp, tint = c.labelTertiary)
                Spacer(Modifier.width(2.dp))
                Text(stringResource(R.string.agent_pip_title), Modifier.weight(1f), style = DshType.xxs12m, color = c.labelPrimary,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                // "Expand this button": the header now carries an explicit enlarge/restore control
                // next to a larger, easier-to-hit collapse button; both are 36 dp hit targets with
                // 18 dp icons and keep their content descriptions.
                PipHeaderButton(
                    icon = R.drawable.dsw_fullscreen_outline,
                    label = stringResource(if (maximized) R.string.agent_pip_resize_restore else R.string.agent_pip_resize_expand),
                    tint = if (maximized) c.business else c.labelSecondary,
                    background = if (maximized) c.businessTertiary else c.bgBase,
                    onClick = { toggleExpanded() },
                    onLongClick = { resetSize() },
                )
                PipHeaderButton(
                    icon = R.drawable.dsw_chevron_up_outline,
                    label = stringResource(R.string.agent_pip_collapse),
                    tint = c.labelPrimary,
                    background = c.bgBase,
                    onClick = { collapsed = true },
                )
            }

            Box(Modifier.fillMaxWidth().aspectRatio(ratio).background(c.bgBase), contentAlignment = Alignment.Center) {
                if (frame != null) {
                    Image(frame, null, Modifier.fillMaxSize().then(if (manual) Modifier.pointerInput(manual, displayId, control.version) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val start = down.position
                            var last = start
                            var moved = false
                            down.consume()
                            while (true) {
                                val event = awaitPointerEvent()
                                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                last = change.position
                                if ((last - start).getDistance() > viewConfiguration.touchSlop) moved = true
                                change.consume()
                                if (!change.pressed) break
                            }
                            val w = size.width.toFloat()
                            val h = size.height.toFloat()
                            if (w > 0f && h > 0f) {
                                val sx = (start.x / w).coerceIn(0f, 1f); val sy = (start.y / h).coerceIn(0f, 1f)
                                if (moved) vm.screenSwipe(displayId, sx, sy, (last.x / w).coerceIn(0f, 1f), (last.y / h).coerceIn(0f, 1f))
                                else vm.screenTap(displayId, sx, sy)
                            }
                        }
                    } else Modifier), contentScale = ContentScale.Fit)
                } else Spinner()
            }

            Row(Modifier.fillMaxWidth().onSizeChanged { statusDp = it.height / density.density }.padding(horizontal = 6.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(stringResource(when (control.mode) {
                    ScreenControl.Mode.Auto -> R.string.agent_pip_auto
                    ScreenControl.Mode.Requesting -> R.string.agent_pip_requesting
                    ScreenControl.Mode.Manual -> R.string.agent_pip_manual
                }), Modifier.weight(1f), style = DshType.xxs12, color = if (manual) c.business else c.labelSecondary,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                // Mika's PiP uses a finger-shaped toggle: grey when the agent operates, blue when the
                // user holds the screen; the same chip hands control back on the second tap.
                val controlLabel = stringResource(if (manual) R.string.agent_pip_continue else R.string.agent_pip_apply)
                when (control.mode) {
                    ScreenControl.Mode.Auto -> PipControlToggle(
                        label = controlLabel, active = false, enabled = true,
                        onClick = { vm.requestScreenControl() },
                    )
                    ScreenControl.Mode.Requesting -> Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) { Spinner(size = 12.dp) }
                    ScreenControl.Mode.Manual -> PipControlToggle(
                        label = controlLabel, active = true, enabled = true,
                        onClick = { vm.continueScreenControl() },
                    )
                }
            }

            if (manual) {
                val compactActions = !AgentPipSizing.actionsFitLabelled(pip.widthDp, typeLabelW, backLabelW)
                Column(Modifier.fillMaxWidth().onSizeChanged { manualDp = it.height / density.density }.padding(horizontal = 6.dp).padding(bottom = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    // The long placeholder would wrap inside a narrow (compact) input; the short
                    // "输入/Type/Ввести" label keeps the field single-line.
                    DInput(value = text, onChange = { text = it; outcome = null }, placeholder = if (compactActions) typeLabel else stringResource(R.string.agent_pip_input_hint),
                        modifier = Modifier.fillMaxWidth(), minHeight = 34.dp)
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(if (compactActions) 2.dp else 4.dp)) {
                        PipAction(typeLabel, R.drawable.dsw_send_outline, enabled = text.isNotBlank(), compact = compactActions, onClick = {
                            scope.launch {
                                outcome = when (val r = vm.typeOnScreen(displayId, text)) {
                                    AgentScreen.InputOutcome.Ok -> { text = ""; null }
                                    else -> r
                                }
                            }
                        })
                        PipMicButton(voice) { voiceComposer.clear(); voice.start() }
                        Spacer(Modifier.weight(1f))
                        PipAction(backLabel, R.drawable.dsw_chevron_left_outline, compact = compactActions, onClick = { vm.screenBack(displayId) })
                    }
                    VoiceStrip(voice, onKeyboard = {})
                    outcome?.takeUnless { it == AgentScreen.InputOutcome.Ok }?.let { o ->
                        Text(stringResource(outcomeRes(o)), style = DshType.xxs12, color = c.warnLabel)
                    }
                }
            }

            // Resize grip: a slim bottom bar with the design system's drag-handle icon. Drag to
            // resize; long-press (or the accessibility click action) restores the default width.
            val resizeHint = stringResource(R.string.agent_pip_resize_handle)
            val resetLabel = stringResource(R.string.agent_pip_resize_reset)
            Box(Modifier.fillMaxWidth().height(24.dp).onSizeChanged { handleDp = it.height / density.density }
                .then(resizeModifier).semantics {
                    contentDescription = resizeHint
                    onClick(label = resetLabel) { resetSize(); true }
                }, contentAlignment = Alignment.Center) {
                // A small pill makes the handle read as "grab here to resize", not as empty padding.
                Box(Modifier.width(44.dp).height(20.dp).clip(Radius.sm).background(c.bgBase), contentAlignment = Alignment.Center) {
                    DIcon(R.drawable.dsw_drag_handle_outline, size = 14.dp, tint = c.labelSecondary)
                }
            }
        }
    }
}

/** Header icon button: 36 dp hit/visible target with an 18 dp icon and a card-coloured fill. */
@Composable
private fun PipHeaderButton(icon: Int, label: String, tint: Color, background: Color, onClick: () -> Unit, onLongClick: (() -> Unit)? = null) {
    Box(Modifier.size(36.dp).clip(Radius.sm).background(background).pressable(onClick, Radius.sm, onLongClick = onLongClick),
        contentAlignment = Alignment.Center) {
        DIcon(icon, size = 18.dp, tint = tint, contentDescription = label)
    }
}

/** PiP action pill: label + icon, or an icon-only circle when the window is too narrow for labels. */
@Composable
private fun PipAction(label: String, icon: Int, enabled: Boolean = true, compact: Boolean = false, onClick: () -> Unit) {
    val c = Dsh.colors
    if (compact) {
        // Icon-only when the window is narrower than the default, so 输入/mic/返回 never clip.
        Box(Modifier.size(28.dp).clip(CircleShape).background(c.bgBase).pressable(onClick, CircleShape, enabled = enabled), contentAlignment = Alignment.Center) {
            DIcon(icon, size = 14.dp, tint = if (enabled) c.labelPrimary else c.labelCaption, contentDescription = label)
        }
    } else {
        Row(Modifier.clip(Radius.sm).background(c.bgBase).pressable(onClick, Radius.sm, enabled = enabled)
            .padding(horizontal = 6.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            DIcon(icon, size = 12.dp, tint = if (enabled) c.labelPrimary else c.labelCaption)
            Text(label, style = DshType.xxs12m, color = if (enabled) c.labelPrimary else c.labelCaption, maxLines = 1)
        }
    }
}

/** Mika-style finger toggle for the virtual screen (grey: agent; blue: you are in control). */
@Composable
private fun PipControlToggle(label: String, active: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val c = Dsh.colors
    Box(
        Modifier.size(28.dp).clip(CircleShape).background(if (active) c.business else c.selector),
        contentAlignment = Alignment.Center,
    ) {
        IconBtn(
            R.drawable.dsw_touch_control_outline, onClick, enabled = enabled,
            contentDescription = label, size = 28.dp, iconSize = 15.dp, shape = CircleShape,
            tint = if (active) Color.White else c.labelPrimary,
        )
    }
}

/** Voice uses DSH's own recognizer but fills only the PiP draft; it never sends to chat. */
@Composable
private fun PipMicButton(voice: VoiceInput, onStart: () -> Unit) {
    val c = Dsh.colors
    val listening = voice.active
    val label = stringResource(if (listening) R.string.voice_stop else R.string.voice_input)
    Box(Modifier.size(28.dp).clip(CircleShape).background(if (listening) c.info else c.bgBase)
        .pressable({
            when (voice.state) {
                io.github.jackwener.dsh.feature.voice.VoiceState.Idle -> onStart()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Countdown -> voice.cancel()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Failed -> voice.cancel()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Listening -> voice.stop()
            }
        }, CircleShape), contentAlignment = Alignment.Center) {
        DIcon(R.drawable.dsw_microphone_outline, size = 14.dp, tint = if (listening) Color.White else c.labelPrimary,
            contentDescription = label)
    }
}

private fun outcomeRes(o: AgentScreen.InputOutcome): Int = when (o) {
    AgentScreen.InputOutcome.NoFocus -> R.string.agent_pip_no_focus
    AgentScreen.InputOutcome.NotInControl -> R.string.agent_pip_take_control_first
    AgentScreen.InputOutcome.NoAccessibility -> R.string.agent_pip_no_accessibility
    AgentScreen.InputOutcome.Failed, AgentScreen.InputOutcome.Ok -> R.string.agent_pip_type_failed
}

/** Live frames of the agent screen (~2 per second) while the PiP is visible. */
@Composable
private fun rememberAgentFrame(vm: HomeViewModel, displayId: Int, maxWidth: Int): ImageBitmap? {
    val owner = LocalLifecycleOwner.current
    val frame by produceState<ImageBitmap?>(null, displayId, maxWidth, owner) {
        owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                vm.agentFrame(displayId, maxWidth)?.let { value = it }
                delay(500)
            }
        }
    }
    return frame
}

private const val PIP_FRAME_WIDTH = 360
