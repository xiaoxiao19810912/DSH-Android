package io.github.jackwener.dsh.core.screen

import io.github.jackwener.dsh.core.capability.AgentScreen
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Mika's ManualControl, adapted to DSH sessions: the user can ask for control of the conversation's
 * agent screen. While the request is pending (waiting for the model's current screen write to end)
 * and while the user holds control, model screen writes are refused; reads stay available. The
 * screen is held (not idle-released) for the whole request/control interval.
 *
 * This class contains only the transport-free coordination. The state machine in [ManualGate] is
 * deliberately pure and synchronized, so its invariants can be tested without Android.
 */
@Singleton
class ScreenControl @Inject constructor(private val agent: AgentScreen) {

    enum class Mode { Auto, Requesting, Manual }

    /** Why a model screen write was refused. */
    enum class Block { UserInControl, ControlRequested }

    data class State(val mode: Mode = Mode.Auto, val version: Long = 0L)

    private class Track {
        val gate = ManualGate()
        @Volatile var held = false
    }

    private val tracks = ConcurrentHashMap<String, Track>()
    private val _states = MutableStateFlow<Map<String, State>>(emptyMap())
    val states: StateFlow<Map<String, State>> = _states.asStateFlow()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    init {
        // A screen that goes away (setting off, Shizuku restart, idle release after a failure) must
        // not leave a hidden control lock behind. AgentScreen's display map is the source of truth.
        scope.launch {
            agent.displays.collect { displays ->
                tracks.keys.filter { it !in displays.keys }.forEach { key ->
                    if (tracks[key]?.gate?.mode != Mode.Auto) finishKey(key)
                }
            }
        }
    }

    private fun key(sessionId: String) = sessionId.substringBefore('/')
    private fun track(sessionId: String) = tracks.getOrPut(key(sessionId)) { Track() }

    /** State for the PiP; absent means Auto. */
    fun state(sessionId: String): State = tracks[key(sessionId)]?.gate?.snapshot() ?: State()
    fun mode(sessionId: String): Mode = state(sessionId).mode

    /**
     * Claim a model screen write. Returns null after claiming, or the reason the write must not run.
     * Reads deliberately do not call this.
     */
    fun beginWrite(sessionId: String): Block? = track(sessionId).gate.beginWrite()

    /** Release a write claimed by [beginWrite] (safe to call in finally). */
    fun endWrite(sessionId: String) {
        tracks[key(sessionId)]?.gate?.endWrite()
    }

    /** Check for a user-control conflict without claiming a write (for tools that wait on the user). */
    fun blocked(sessionId: String): Block? = when (mode(sessionId)) {
        Mode.Auto -> null
        Mode.Requesting -> Block.ControlRequested
        Mode.Manual -> Block.UserInControl
    }

    /**
     * Ask for control. Writes started before this call finish first; writes started after it are
     * refused. If the in-flight write does not finish within ten seconds the request is abandoned.
     */
    suspend fun request(sessionId: String) {
        val k = key(sessionId)
        val t = track(sessionId)
        if (!t.gate.beginRequest()) return
        if (agent.retain(sessionId)) t.held = true
        publish()
        val drained = withTimeoutOrNull(10_000) {
            while (t.gate.writes > 0) delay(50)
            true
        } ?: false
        if (!drained || !t.gate.enterManual()) {
            if (t.gate.mode != Mode.Auto) t.gate.finish()
            releaseTrack(k, t)
            publish()
            return
        }
        publish()
    }

    /** The user is done: release the screen and allow model writes again. */
    fun finish(sessionId: String) = finishKey(key(sessionId))

    private fun finishKey(k: String) {
        val t = tracks[k] ?: return
        if (t.gate.mode != Mode.Auto) t.gate.finish()
        releaseTrack(k, t)
        publish()
    }

    private fun releaseTrack(k: String, t: Track) {
        if (t.held) {
            agent.releaseHold(k)
            t.held = false
        }
    }

    private fun publish() {
        _states.value = tracks.entries
            .mapNotNull { (k, t) -> t.gate.snapshot().takeIf { it.mode != Mode.Auto }?.let { k to it } }
            .toMap()
    }
}

/**
 * The pure part of the control hand-off: mode and in-flight write count. All methods are
 * synchronized; [ScreenControl] is the only production caller and tests drive this directly.
 */
internal class ManualGate {
    var mode: ScreenControl.Mode = ScreenControl.Mode.Auto
        private set
    var writes: Int = 0
        private set
    private var version = 0L

    @Synchronized
    fun beginWrite(): ScreenControl.Block? = when (mode) {
        ScreenControl.Mode.Auto -> {
            writes++
            null
        }
        ScreenControl.Mode.Requesting -> ScreenControl.Block.ControlRequested
        ScreenControl.Mode.Manual -> ScreenControl.Block.UserInControl
    }

    @Synchronized
    fun endWrite() {
        if (writes > 0) writes--
    }

    @Synchronized
    fun beginRequest(): Boolean {
        if (mode != ScreenControl.Mode.Auto) return false
        mode = ScreenControl.Mode.Requesting
        version++
        return true
    }

    @Synchronized
    fun enterManual(): Boolean {
        if (mode != ScreenControl.Mode.Requesting || writes != 0) return false
        mode = ScreenControl.Mode.Manual
        version++
        return true
    }

    @Synchronized
    fun finish() {
        if (mode == ScreenControl.Mode.Auto) return
        mode = ScreenControl.Mode.Auto
        version++
    }

    @Synchronized
    fun snapshot() = ScreenControl.State(mode, version)
}
