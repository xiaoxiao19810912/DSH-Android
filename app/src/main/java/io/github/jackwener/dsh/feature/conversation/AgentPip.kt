package io.github.jackwener.dsh.feature.conversation

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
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
 * - live frames of the conversation's virtual display, draggable and collapsible;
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
    val frame = rememberAgentFrame(vm, displayId, PIP_FRAME_WIDTH)
    val manual = control.mode == ScreenControl.Mode.Manual
    val requesting = control.mode == ScreenControl.Mode.Requesting
    val aspect = frame?.let { it.width.toFloat() / it.height } ?: 0.46f
    val scope = rememberCoroutineScope()

    var collapsed by rememberSaveable(displayId) { mutableStateOf(false) }
    var pipSize by remember { mutableStateOf(IntSize.Zero) }
    var drag by remember(displayId) { mutableStateOf(Offset.Zero) }
    var text by rememberSaveable(displayId) { mutableStateOf("") }
    var outcome by remember(displayId) { mutableStateOf<AgentScreen.InputOutcome?>(null) }

    // A private composer keeps DSH's proven voice recognizer (on-device/service/cloud) away from
    // the conversation draft. The final utterance fills our field; nothing is sent to chat.
    val voiceComposer = remember(displayId) { ComposerState() }
    val voice = rememberVoiceInput(voiceComposer) {
        text = voiceComposer.text
        voiceComposer.clear()
    }
    LaunchedEffect(manual) { if (!manual) voice.cancel() }

    BoxWithConstraints(modifier.fillMaxSize()) {
        val parentW = with(density) { maxWidth.toPx() }
        val parentH = with(density) { maxHeight.toPx() }
        fun clamp(o: Offset, s: IntSize): Offset {
            val minX = -(parentW - s.width).coerceAtLeast(0f)
            val maxY = (parentH - s.height).coerceAtLeast(0f)
            return Offset(o.x.coerceIn(minX, 0f), o.y.coerceIn(0f, maxY))
        }
        LaunchedEffect(parentW, parentH, pipSize) { drag = clamp(drag, pipSize) }

        // The corner is the resting place; positive x would fall off-screen, so x lives in
        // [-(parent-width), 0] while y starts below the top edge.
        val dragModifier = Modifier.pointerInput(parentW, parentH, pipSize) {
            detectDragGestures { change, amount ->
                change.consume()
                drag = clamp(drag + amount, pipSize)
            }
        }

        if (collapsed) {
            Box(Modifier.align(Alignment.TopEnd).offset { IntOffset(drag.x.roundToInt(), drag.y.roundToInt()) }
                .size(44.dp).clip(CircleShape).background(c.bgModule).hairline(CircleShape, c.borderL2)
                .then(dragModifier).pressable({ collapsed = false }, CircleShape), contentAlignment = Alignment.Center) {
                DIcon(R.drawable.dsw_fullscreen_outline, size = 18.dp, tint = if (manual) c.business else c.labelPrimary,
                    contentDescription = stringResource(R.string.agent_pip_expand))
            }
            return@BoxWithConstraints
        }

        Column(Modifier.align(Alignment.TopEnd).offset { IntOffset(drag.x.roundToInt(), drag.y.roundToInt()) }
            .width(PIP_WIDTH).onSizeChanged { pipSize = it }.clip(Radius.lg).background(c.bgModule)
            .hairline(Radius.lg, c.borderL2)) {
            Row(Modifier.fillMaxWidth().padding(start = 8.dp, end = 2.dp, top = 2.dp, bottom = 0.dp), verticalAlignment = Alignment.CenterVertically) {
                DIcon(R.drawable.dsw_chevrons_up_down_outline, size = 14.dp, tint = c.labelTertiary)
                Spacer(Modifier.width(2.dp))
                Text(stringResource(R.string.agent_pip_title), Modifier.weight(1f).then(dragModifier),
                    style = DshType.xxs12m, color = c.labelPrimary, maxLines = 1)
                IconBtn(R.drawable.dsw_chevron_up_outline, { collapsed = true }, size = 28.dp, iconSize = 14.dp,
                    tint = c.labelSecondary, contentDescription = stringResource(R.string.agent_pip_collapse))
            }

            Box(Modifier.fillMaxWidth().aspectRatio(aspect).background(c.bgBase), contentAlignment = Alignment.Center) {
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

            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(stringResource(when (control.mode) {
                    ScreenControl.Mode.Auto -> R.string.agent_pip_auto
                    ScreenControl.Mode.Requesting -> R.string.agent_pip_requesting
                    ScreenControl.Mode.Manual -> R.string.agent_pip_manual
                }), Modifier.weight(1f), style = DshType.xxs12, color = if (manual) c.business else c.labelSecondary, maxLines = 2)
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
                Column(Modifier.fillMaxWidth().padding(horizontal = 6.dp).padding(bottom = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    DInput(value = text, onChange = { text = it; outcome = null }, placeholder = stringResource(R.string.agent_pip_input_hint),
                        modifier = Modifier.fillMaxWidth(), minHeight = 34.dp)
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        PipAction(stringResource(R.string.agent_pip_type), R.drawable.dsw_send_outline, enabled = text.isNotBlank(), {
                            scope.launch {
                                outcome = when (val r = vm.typeOnScreen(displayId, text)) {
                                    AgentScreen.InputOutcome.Ok -> { text = ""; null }
                                    else -> r
                                }
                            }
                        })
                        PipMicButton(voice) { voiceComposer.clear(); voice.start() }
                        Spacer(Modifier.weight(1f))
                        PipAction(stringResource(R.string.agent_pip_back), R.drawable.dsw_chevron_left_outline, onClick = { vm.screenBack(displayId) })
                    }
                    VoiceStrip(voice, onKeyboard = {})
                    outcome?.takeUnless { it == AgentScreen.InputOutcome.Ok }?.let { o ->
                        Text(stringResource(outcomeRes(o)), style = DshType.xxs12, color = c.warnLabel)
                    }
                }
            }
        }
    }
}

/** Compact pill used by the narrow PiP; label + icon, disabled while a request is in flight. */
@Composable
private fun PipAction(label: String, icon: Int, enabled: Boolean = true, onClick: () -> Unit) {
    val c = Dsh.colors
    Row(Modifier.clip(Radius.sm).background(c.selector).pressable(onClick, Radius.sm, enabled = enabled)
        .padding(horizontal = 6.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        DIcon(icon, size = 12.dp, tint = if (enabled) c.labelPrimary else c.labelCaption)
        Text(label, style = DshType.xxs12m, color = if (enabled) c.labelPrimary else c.labelCaption, maxLines = 1)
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
            tint = if (active) androidx.compose.ui.graphics.Color.White else c.labelPrimary,
        )
    }
}

/** Voice uses DSH's own recognizer but fills only the PiP draft; it never sends to chat. */
@Composable
private fun PipMicButton(voice: VoiceInput, onStart: () -> Unit) {
    val c = Dsh.colors
    val listening = voice.active
    val label = stringResource(if (listening) R.string.voice_stop else R.string.voice_input)
    Box(Modifier.size(28.dp).clip(CircleShape).background(if (listening) c.info else c.selector)
        .pressable({
            when (voice.state) {
                io.github.jackwener.dsh.feature.voice.VoiceState.Idle -> onStart()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Countdown -> voice.cancel()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Failed -> voice.cancel()
                is io.github.jackwener.dsh.feature.voice.VoiceState.Listening -> voice.stop()
            }
        }, CircleShape), contentAlignment = Alignment.Center) {
        DIcon(R.drawable.dsw_microphone_outline, size = 14.dp, tint = if (listening) androidx.compose.ui.graphics.Color.White else c.labelPrimary,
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

private val PIP_WIDTH = 156.dp
private const val PIP_FRAME_WIDTH = 360
