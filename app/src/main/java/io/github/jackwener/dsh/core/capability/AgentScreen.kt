package io.github.jackwener.dsh.core.capability

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.SystemClock
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import dagger.hilt.android.qualifiers.ApplicationContext
import io.github.jackwener.dsh.core.data.SettingsRepository
import io.github.jackwener.dsh.core.platform.AppVisibility
import io.github.jackwener.dsh.core.platform.DisplayTiers
import io.github.jackwener.dsh.core.platform.ShizukuShell
import io.github.jackwener.dsh.core.screen.AgentDisplay
import io.github.jackwener.dsh.core.screen.StatusBarWindow
import io.github.jackwener.dsh.core.screen.StatusBarWindows
import io.github.jackwener.dsh.service.DshAccessibilityService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import javax.inject.Inject
import javax.inject.Singleton

/** One task as the shell service reports it (IShellService.tasks). */
data class TaskRow(val taskId: Int, val displayId: Int, val packageName: String, val topActivity: String, val standard: Boolean, val visible: Boolean?) {
    companion object {
        fun parse(raw: String?): List<TaskRow> = raw.orEmpty().lineSequence().mapNotNull { l ->
            val p = l.split('\t')
            if (p.size < 6) return@mapNotNull null
            TaskRow(p[0].toIntOrNull() ?: return@mapNotNull null, p[1].toIntOrNull() ?: return@mapNotNull null, p[2], p[3], p[4] == "1",
                when (p[5]) { "1" -> true; "0" -> false; else -> null })
        }.toList()

        /** [pkg] is what the user is looking at on the main screen (a visible task, or the top one when visibility is unknown). */
        fun inUseOnMain(rows: List<TaskRow>, pkg: String): Boolean =
            rows.filter { it.displayId == Display.DEFAULT_DISPLAY }.withIndex().any { (i, t) -> t.packageName == pkg && (t.visible ?: (i == 0)) }

        /**
         * The task an agent action opened on the user's screen: the main screen's top task changed
         * since [topBefore], is an ordinary app (not home/recents, not [excluded]) and did not come
         * from the agent display by a takeover ([handedOver]). Null when nothing spilled over.
         */
        fun spilled(rows: List<TaskRow>, topBefore: Int?, excluded: Set<String>, handedOver: Int?): TaskRow? {
            val top = rows.firstOrNull { it.displayId == Display.DEFAULT_DISPLAY } ?: return null
            if (top.taskId == topBefore || top.taskId == handedOver || !top.standard || top.packageName.isEmpty() || top.packageName in excluded) return null
            return top
        }

        /** "Open with…" / share pickers: left on the main screen for the user to choose. */
        fun isChooser(t: TaskRow) = t.packageName == "android" || "intentresolver" in t.packageName ||
            "Resolver" in t.topActivity || "Chooser" in t.topActivity

        /**
         * The ordinary app the user is looking at on the main screen (Mika's "current user app").
         * Tasks are reported most recent first, so only the first main-display row counts: if that
         * is the launcher or a system page, there is no user app to take over even when an older
         * app task is still below it.
         */
        fun topUserTask(rows: List<TaskRow>, excluded: Set<String>): TaskRow? {
            val top = rows.firstOrNull { it.displayId == Display.DEFAULT_DISPLAY } ?: return null
            return top.takeIf { it.standard && it.packageName.isNotEmpty() && it.packageName !in excluded && !isChooser(it) }
        }
    }
}

/**
 * Where a screen/app call acts: the session's agent display, or the user's screen ([note] says why).
 * [off]: the agent display is off and could not be brought back; the call should fail with agent_display_off and this message.
 */
data class ScreenTarget(val displayId: Int, val agent: Boolean, val note: String? = null, val off: String? = null)

/**
 * The agent's own screen (docs/AGENT-SCREEN-V2.md §1): one virtual display per conversation,
 * created through Shizuku on the first app_launch / app_open_link, released after 10 idle minutes
 * (and with the shell service, i.e. when DSH exits). Apps opened there are muted until they leave
 * it or the user opens them on the main screen. Without Shizuku, on Android 10 or with the setting
 * off, everything stays on the main screen.
 */
@Singleton
class AgentScreen @Inject constructor(
    @ApplicationContext private val context: Context,
    private val shizuku: ShizukuShell,
    private val settings: SettingsRepository,
    private val textInput: TextInput,
) {
    private class Slot(@Volatile var displayId: Int, @Volatile var flags: Int?) {
        /** In its own display (power) group (Android 13+ trusted display); null when the service did not say. */
        val ownGroup: Boolean? get() = flags?.let(DisplayTiers::ownGroup)
        @Volatile var lastUsed = SystemClock.elapsedRealtime()
        /** Waits that need the display kept (a takeover card): it is not released as idle meanwhile. */
        val holds = AtomicInteger()
        val muted: MutableSet<String> = ConcurrentHashMap.newKeySet()
        /** The task given to the user (hand_to_user / 我来接管), while it is on the main screen. */
        @Volatile var handedOver: TaskRow? = null
        /**
         * Tasks that were moved here from the user's own screen by take_user_app.
         * They are still the user's tasks: release tries to move them back instead of
         * destroying them with the display, and present_to_user clears them one by one.
         */
        val fromUser: MutableSet<Int> = ConcurrentHashMap.newKeySet()
        /** The user took the app over from the preview; agent-screen actions stop until they speak. */
        @Volatile var userTookOver = false
        /** The real status-bar window owned by this display (Mika-dev); removed before the display. */
        @Volatile var statusBar: StatusBarWindow? = null
        /** App-process frame source when this display was created with our Surface; null on the shell-JPEG fallback. */
        @Volatile var agentDisplay: AgentDisplay? = null
    }

    private val slots = ConcurrentHashMap<String, Slot>()
    private val mutex = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val _displays = MutableStateFlow<Map<String, Int>>(emptyMap())
    /** Conversation (root session id) → its agent display, for the live preview. */
    val displays: StateFlow<Map<String, Int>> = _displays.asStateFlow()
    /** Set while some app may be muted, so a DSH killed meanwhile gives the sound back on its next start. */
    private val prefs by lazy { context.getSharedPreferences("agent_screen", Context.MODE_PRIVATE) }

    init {
        scope.launch {
            while (true) {
                delay(TICK_MS)
                val now = SystemClock.elapsedRealtime()
                // Never idle-release while DSH is on screen. Releasing a screen that still holds a
                // user's app (fromUser, e.g. the floating ball's 问这一屏) moves that task back to
                // display 0; Android fronts it and rotates the phone, throwing the user out of DSH
                // and the PiP after ten quiet minutes. Even in the background, moving it to display 0
                // would front it over whatever the user is doing (2026-12-15 06:00 斗地主), so such
                // a screen is held until the user explicitly hands it back or stops the session.
                val foreground = AppVisibility.isForeground
                for ((id, s) in slots) {
                    if (idleReleaseDue(now, s.lastUsed, s.holds.get(), foreground, ownsUserTask = s.fromUser.isNotEmpty())) {
                        release(id)
                    } else if (foreground && s.holds.get() == 0) {
                        // Keep the idle clock from expiring while the user is looking at DSH: when
                        // they switch away, the screen gets the full grace period, not an immediate
                        // hand-back that would pop the app to the front of whatever they opened.
                        s.lastUsed = now
                    }
                }
                unmuteOnMain()
            }
        }
    }

    /** Why the latest attempt to create an agent screen failed ("SecurityException: …"); null once one was created. For Doctor and diagnostics. */
    @Volatile var lastCreateError: String? = null
        private set

    /**
     * Set when this device only allows the degraded, untrusted agent screen (#60: no ADD_TRUSTED_DISPLAY for shell),
     * e.g. "untrusted display: no ADD_TRUSTED_DISPLAY, SDK 31". Remembered for this build, so Doctor and diagnostics
     * know before the first screen of a new process.
     */
    val degradedReason: String?
        get() = degradedFromPrefs(prefs.getString(DEGRADED, null), Build.FINGERPRINT.orEmpty())

    private fun key(sessionId: String) = sessionId.substringBefore('/')
    private fun alive(displayId: Int) = context.getSystemService(DisplayManager::class.java).getDisplay(displayId) != null

    /** Why this call cannot use an agent screen (model-facing), or null when it can. */
    suspend fun unavailableReason(): String? = when {
        Build.VERSION.SDK_INT < 30 -> "the agent screen needs Android 11 or newer"
        !settings.current().agentScreen -> "the user turned off \"operate apps on the agent screen\" in DSH settings"
        !shizuku.available -> shizuku.access.state.value.reason
        else -> null
    }

    /** The session's live agent display, or null (a display lost with a Shizuku restart is dropped here). */
    fun current(sessionId: String): Int? {
        val k = key(sessionId)
        val s = slots[k] ?: return null
        if (alive(s.displayId)) return s.displayId
        s.statusBar?.remove()
        s.agentDisplay?.release()
        slots.remove(k, s)
        publish()
        return null
    }

    /**
     * Resolves a tool's `screen` argument. [create]: app_launch / app_open_link may open the agent
     * screen; reads and gestures only use one that exists.
     */
    suspend fun target(sessionId: String, screen: String?, create: Boolean = false): ScreenTarget {
        if (screen == "main") return ScreenTarget(Display.DEFAULT_DISPLAY, false)
        // Turning the setting off also ends the agent screens that are open.
        if (current(sessionId) != null && !settings.current().agentScreen) release(sessionId)
        current(sessionId)?.let { touch(sessionId); return awake(sessionId, it) }
        if (!create) return ScreenTarget(Display.DEFAULT_DISPLAY, false,
            if (screen == "agent") "There is no agent screen in this conversation yet (app_launch / app_open_link open one); this is the user's screen." else null)
        val why = unavailableReason()
            ?: return ensure(sessionId)?.let { ScreenTarget(it, true) }
                ?: ScreenTarget(Display.DEFAULT_DISPLAY, false, failureNote(lastCreateError))
        return ScreenTarget(Display.DEFAULT_DISPLAY, false, "Working on the user's own screen ($why).")
    }

    private suspend fun ensure(sessionId: String): Int? = mutex.withLock {
        current(sessionId)?.let { return it }
        val created = create() ?: return null
        val s = Slot(created.id, flagsOf(created.id))
        s.agentDisplay = created.display
        slots[key(sessionId)] = s
        s.statusBar = attachStatusBar(created.id, created.display)
        publish()
        created.id
    }

    /** The display and, when the app's Surface was accepted, its frame source. */
    private class Created(val id: Int, val display: AgentDisplay?)

    /**
     * A new agent display the size of the main screen (caller holds [mutex]), or null with
     * [lastCreateError] set. Prefer a display rendering into our ImageReader; an old Shizuku
     * process, or a Surface refusal, falls back to the shell's own reader.
     */
    private suspend fun create(): Created? {
        val m = DisplayMetrics().also {
            @Suppress("DEPRECATION") context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(it)
        }
        val local = runCatching { AgentDisplay(m.widthPixels, m.heightPixels) }.getOrNull()
        val created = runCatching {
            withContext(Dispatchers.IO) {
                val svc = shizuku.service()
                var usedLocal = local != null
                var id = if (usedLocal) {
                    try {
                        svc.createDisplayWithSurface(local!!.surface, m.widthPixels, m.heightPixels, m.densityDpi)
                    } catch (t: Throwable) {
                        // An older shell process does not know transaction 21: use its own ImageReader.
                        Log.i(TAG, "createDisplayWithSurface unavailable; using shell frames", t)
                        usedLocal = false
                        svc.createDisplay(m.widthPixels, m.heightPixels, m.densityDpi)
                    }
                } else svc.createDisplay(m.widthPixels, m.heightPixels, m.densityDpi)
                if (usedLocal && id < 0) {
                    // The Surface path failed (not an AIDL mismatch): keep the old path working.
                    usedLocal = false
                    id = svc.createDisplay(m.widthPixels, m.heightPixels, m.densityDpi)
                }
                // An older service process (before lastDisplayError) answers without a reason.
                Triple(id, usedLocal, if (id < 0) runCatching { svc.lastDisplayError() }.getOrNull() else null)
            }
        }.onFailure { Log.w(TAG, "createDisplay failed", it) }
        val id = created.getOrNull()?.first?.takeIf { it >= 0 }
        if (id == null) {
            local?.release()
            lastCreateError = createFailure(created.getOrNull()?.third, created.exceptionOrNull())
            Log.w(TAG, "agent screen not created: $lastCreateError")
            return null
        }
        val keepLocal = created.getOrNull()?.second == true
        if (!keepLocal) local?.release()
        lastCreateError = null
        return Created(id, local?.takeIf { keepLocal })
    }

    /** The flags [displayId] was created with (null: unknown, an older service), noting a degraded screen for diagnostics. */
    private suspend fun flagsOf(displayId: Int): Int? {
        val flags = runCatching { withContext(Dispatchers.IO) { shizuku.service().displayFlags(displayId) } }.getOrNull()?.takeIf { it > 0 } ?: return null
        val degraded = DisplayTiers.degradedReason(flags, Build.VERSION.SDK_INT)
        if (degraded != null) Log.w(TAG, "agent display $displayId is degraded: $degraded")
        val stored = degraded?.let { Build.FINGERPRINT.orEmpty().replace('\t', ' ') + "\t" + it }
        if (prefs.getString(DEGRADED, null) != stored) prefs.edit().apply { if (stored == null) remove(DEGRADED) else putString(DEGRADED, stored) }.apply()
        return flags
    }

    private fun state(displayId: Int): Int =
        context.getSystemService(DisplayManager::class.java).getDisplay(displayId)?.state ?: Display.STATE_UNKNOWN

    /**
     * The session's agent display, checked to be on before a call uses it. Android can turn it off after a
     * long idle stretch (#56: black frames, no app); it is then woken, else recreated with its apps moved over.
     */
    private suspend fun awake(sessionId: String, displayId: Int): ScreenTarget {
        if (!displayOff(state(displayId))) return ScreenTarget(displayId, true)
        return mutex.withLock {
            val s = slots[key(sessionId)] ?: return@withLock ScreenTarget(displayId, true, off = offMessage(null))
            // Another call may have brought it back meanwhile.
            if (!displayOff(state(s.displayId))) return@withLock ScreenTarget(s.displayId, true)
            Log.w(TAG, "agent display ${s.displayId} is off (state ${state(s.displayId)})")
            if (runCatching { withContext(Dispatchers.IO) { shizuku.service().wakeDisplay(s.displayId) } }.getOrDefault(false)) {
                repeat(10) {
                    if (!displayOff(state(s.displayId))) return@withLock ScreenTarget(s.displayId, true)
                    delay(100)
                }
            }
            if (!shouldRecreate(Build.VERSION.SDK_INT, state(Display.DEFAULT_DISPLAY), s.ownGroup)) return@withLock ScreenTarget(s.displayId, true, off = offMessage(null, mainOff = true))
            recreate(s)
        }
    }

    /** Replaces [s]'s display with a new one; its tasks are moved over (keeping their state) or, failing that, relaunched. */
    private suspend fun recreate(s: Slot): ScreenTarget {
        val old = s.displayId
        val carried = carryOver(tasks(), old)
        val created = create() ?: return ScreenTarget(old, true, off = offMessage(lastCreateError))
        val id = created.id
        val oldFrames = s.agentDisplay
        s.displayId = id
        s.agentDisplay = created.display
        s.flags = flagsOf(id)
        s.statusBar?.remove()
        s.statusBar = attachStatusBar(id, created.display)
        publish()
        val stuck = carried.filterNot { move(it.taskId, id) }
        // Content left on the old display goes with it (DESTROY_CONTENT_ON_REMOVAL); relaunched below.
        runCatching { withContext(Dispatchers.IO) { shizuku.service().releaseDisplay(old) } }.onFailure { Log.w(TAG, "release failed", it) }
        oldFrames?.release()
        stuck.map { it.packageName }.distinct().forEach { pkg ->
            val c = runCatching { context.packageManager.getLaunchIntentForPackage(pkg)?.component }.getOrNull() ?: return@forEach
            shizuku.exec("am start --display $id -n ${c.flattenToShortString()}")
        }
        Log.i(TAG, "agent display $old was off; recreated as $id with ${carried.size} task(s)")
        return ScreenTarget(id, true, recoveredNote(carried.map { label(it.packageName) }.distinct()))
    }

    fun touch(sessionId: String) { slots[key(sessionId)]?.lastUsed = SystemClock.elapsedRealtime() }

    /** Runs [block] (a wait for the user) with the session's agent screen kept from idle release. */
    suspend fun <T> holding(sessionId: String, block: suspend () -> T): T {
        val s = slots[key(sessionId)] ?: return block()
        s.holds.incrementAndGet()
        try {
            return block()
        } finally {
            s.holds.decrementAndGet()
            s.lastUsed = SystemClock.elapsedRealtime()
        }
    }

    /** Keep the session's agent screen alive while the user controls it; false when there is no screen. */
    fun retain(sessionId: String): Boolean {
        val s = slots[key(sessionId)] ?: return false
        s.holds.incrementAndGet()
        s.lastUsed = SystemClock.elapsedRealtime()
        return true
    }

    /** Release a hold taken by [retain] (never goes below zero). */
    fun releaseHold(sessionId: String) {
        val s = slots[key(sessionId)] ?: return
        s.holds.updateAndGet { (it - 1).coerceAtLeast(0) }
        s.lastUsed = SystemClock.elapsedRealtime()
    }

    suspend fun release(sessionId: String) {
        val s = slots[key(sessionId)] ?: return
        // Handing the user's own tasks back is part of releasing their screen. If Android
        // refuses, keep the display (and retry on the next tick) rather than destroying content.
        if (s.fromUser.isNotEmpty()) {
            val rows = tasks()
            val onAgent = rows.filter { it.displayId == s.displayId && it.taskId in s.fromUser }
            for (t in onAgent) {
                if (!move(t.taskId, Display.DEFAULT_DISPLAY)) {
                    Log.w(TAG, "release postponed: could not return ${t.packageName} to the user's screen")
                    return
                }
                s.fromUser.remove(t.taskId)
                unmute(s, t.packageName)
            }
        }
        s.statusBar?.remove()
        s.statusBar = null
        if (!slots.remove(key(sessionId), s)) return
        publish()
        s.muted.toList().forEach { unmute(s, it) }
        runCatching { withContext(Dispatchers.IO) { shizuku.service().releaseDisplay(s.displayId) } }.onFailure { Log.w(TAG, "release failed", it) }
        s.agentDisplay?.release()
        s.agentDisplay = null
    }

    private fun publish() = _displays.update { slots.mapValues { it.value.displayId } }

    // ---- sound ---------------------------------------------------------------------------------

    /**
     * Mutes [pkg] while it is on the session's agent screen (no-op when already muted). PLAY_AUDIO is
     * per app, so an app the user has open on the main screen is left alone.
     */
    suspend fun mute(sessionId: String, pkg: String?) {
        val s = slots[key(sessionId)] ?: return
        if (pkg.isNullOrEmpty() || pkg == context.packageName || pkg in s.muted || inUseOnMain(pkg)) return
        prefs.edit().putBoolean(MUTE_PENDING, true).apply()
        if (runCatching { withContext(Dispatchers.IO) { shizuku.service().setAudioMuted(pkg, true) } }.getOrDefault(false)) s.muted += pkg
    }

    /** The sound comes back once no conversation's agent screen holds [pkg] muted. */
    private suspend fun unmute(s: Slot, pkg: String) {
        if (!s.muted.remove(pkg) || slots.values.any { pkg in it.muted }) return
        val ok = runCatching { withContext(Dispatchers.IO) { shizuku.service().setAudioMuted(pkg, false) } }.getOrDefault(false)
        if (ok && slots.values.all { it.muted.isEmpty() }) prefs.edit().remove(MUTE_PENDING).apply()
    }

    /** Muted apps the user opened on the main screen get their sound back. */
    private suspend fun unmuteOnMain() {
        if (slots.values.all { it.muted.isEmpty() }) return
        val rows = tasks()
        slots.values.forEach { s -> s.muted.filter { TaskRow.inUseOnMain(rows, it) }.forEach { unmute(s, it) } }
    }

    /** A previous DSH process ended with apps muted (killed before it could restore them): restore them now. */
    suspend fun restoreLeftoverMutes() {
        if (!prefs.getBoolean(MUTE_PENDING, false) || slots.isNotEmpty() || !shizuku.available) return
        runCatching { withContext(Dispatchers.IO) { shizuku.service().restoreAudio() } }
            .onSuccess { prefs.edit().remove(MUTE_PENDING).apply() }.onFailure { Log.w(TAG, "restoring muted apps failed", it) }
    }

    // ---- tasks ---------------------------------------------------------------------------------

    suspend fun tasks(): List<TaskRow> = runCatching { withContext(Dispatchers.IO) { TaskRow.parse(shizuku.service().tasks()) } }.getOrDefault(emptyList())

    suspend fun inUseOnMain(pkg: String): Boolean = TaskRow.inUseOnMain(tasks(), pkg)

    /** The agent display that currently owns an ordinary task for [pkg], if any (for cross-session arbitration). */
    suspend fun agentTaskOwner(pkg: String): AgentTaskOwner? {
        val owners = displays.value.entries.associate { (session, display) -> display to session }
        return agentTaskOwnerOf(pkg, tasks(), owners)
    }

    private suspend fun move(taskId: Int, displayId: Int) = runCatching { withContext(Dispatchers.IO) { shizuku.service().moveTask(taskId, displayId) } }.getOrDefault(false)

    /** Moves the agent screen's top task (login and payment pages often open their own task) to the user's screen, with sound. */
    suspend fun handToUser(sessionId: String, byUser: Boolean = false): TaskRow? {
        val s = slots[key(sessionId)] ?: return null
        val top = tasks().firstOrNull { it.displayId == s.displayId } ?: return null
        // Set first, so the pull-back watcher does not take the arriving task for a spill.
        s.handedOver = top
        if (!move(top.taskId, Display.DEFAULT_DISPLAY)) { s.handedOver = null; return null }
        if (byUser) s.userTookOver = true
        unmute(s, top.packageName)
        return top
    }

    /** Puts the handed-over task back on the agent screen (muted again). False when it is gone or could not move. */
    suspend fun takeBack(sessionId: String): Boolean {
        val s = slots[key(sessionId)] ?: return false
        val t = s.handedOver ?: return false
        s.handedOver = null
        s.lastUsed = SystemClock.elapsedRealtime()
        if (tasks().none { it.taskId == t.taskId } || !move(t.taskId, s.displayId)) return false
        mute(sessionId, t.packageName)
        return true
    }

    /** The task stays with the user (我自己做完了): forget it without moving. */
    fun leaveWithUser(sessionId: String) {
        val s = slots[key(sessionId)] ?: return
        s.handedOver?.let { s.fromUser.remove(it.taskId) }
        s.handedOver = null
    }

    fun userTookOver(sessionId: String) = slots[key(sessionId)]?.userTookOver == true

    /** The user spoke again: agent-screen actions may resume, and an app they took over stays theirs. */
    fun clearUserTakeover(sessionId: String) {
        val s = slots[key(sessionId)] ?: return
        if (s.userTookOver) s.handedOver = null
        s.userTookOver = false
    }

    /** Result of taking the user's current app into this conversation's agent screen. */
    sealed interface TakeUserAppResult {
        data class Moved(val task: TaskRow) : TakeUserAppResult
        data class Relaunched(val packageName: String) : TakeUserAppResult
        data class Failed(val code: String, val message: String) : TakeUserAppResult
    }

    /** Result of moving the agent screen's current app back to the user's own screen. */
    sealed interface PresentResult {
        data class Moved(val task: TaskRow) : PresentResult
        data class Failed(val code: String, val message: String) : PresentResult
    }

    /**
     * Mika's `phone_take_user_app`: move the task the user is looking at (same window, same page)
     * onto the conversation's agent screen. When Android refuses the move, open the same app
     * fresh on the agent screen just like Mika does, and say that the page may not be preserved.
     */
    suspend fun takeUserApp(sessionId: String): TakeUserAppResult {
        val target = target(sessionId, null, create = true)
        if (target.off != null) return TakeUserAppResult.Failed("agent_display_off", target.off)
        if (!target.agent) {
            val message = target.note ?: unavailableReason() ?: "The agent screen is not available."
            return TakeUserAppResult.Failed("agent_display_unavailable", message)
        }
        val s = slots[key(sessionId)] ?: return TakeUserAppResult.Failed("agent_display_unavailable", "The agent screen went away before the app could be moved.")
        val top = TaskRow.topUserTask(tasks(), excludedFromTake()) ?: return TakeUserAppResult.Failed("no_user_app",
            "The user's screen shows no ordinary app right now (home screen, DSH itself, or a system page). Ask which app they mean, then open it with app_launch.")
        agentTaskOwner(top.packageName)?.takeIf { it.sessionId != key(sessionId) }?.let { other ->
            return TakeUserAppResult.Failed("app_on_other_agent_screen",
                "${label(top.packageName)} (${top.packageName}) is already open on another conversation's virtual screen. " +
                    "Stop or switch to that conversation, or ask the user which one should keep it; it was not taken over by this one.")
        }
        if (move(top.taskId, s.displayId)) {
            s.fromUser += top.taskId
            s.lastUsed = SystemClock.elapsedRealtime()
            mute(sessionId, top.packageName)
            return TakeUserAppResult.Moved(top)
        }
        // Fallback from Mika's UserAppHandoff.adopt: open the same package fresh on the
        // agent screen, with a warning that the page the user was on may not be preserved.
        val launched = launchFreshOnAgent(s.displayId, top.packageName)
        if (!launched) return TakeUserAppResult.Failed("take_failed",
            "Android did not move ${label(top.packageName)} (${top.packageName}) to the agent screen, and opening it there also failed. " +
                "It is still on the user's screen; tell them, or work on it with screen: \"main\".")
        s.lastUsed = SystemClock.elapsedRealtime()
        mute(sessionId, top.packageName)
        return TakeUserAppResult.Relaunched(top.packageName)
    }

    /**
     * Mika's `phone_present_to_user`: move the task currently on the agent screen back to the
     * user's main screen, keeping the task and its page, and give its sound back.
     */
    suspend fun presentToUser(sessionId: String): PresentResult {
        val s = slots[key(sessionId)] ?: return PresentResult.Failed("nothing_to_present", "This conversation has no agent screen, so there is no app to hand back.")
        val top = tasks().firstOrNull { it.displayId == s.displayId && it.standard && it.packageName.isNotEmpty() && !TaskRow.isChooser(it) }
            ?: return PresentResult.Failed("nothing_to_present", "No ordinary app is open on the agent screen to hand to the user.")
        if (!move(top.taskId, Display.DEFAULT_DISPLAY)) return PresentResult.Failed("present_failed",
            "Android did not move ${label(top.packageName)} (${top.packageName}) to the user's screen; it is still on the agent screen. " +
                "Tell the user to open it from recent apps, or ask before trying again.")
        s.fromUser.remove(top.taskId)
        if (s.handedOver?.taskId == top.taskId) s.handedOver = null
        s.lastUsed = SystemClock.elapsedRealtime()
        unmute(s, top.packageName)
        return PresentResult.Moved(top)
    }

    /** Packages that must never be mistaken for "the app the user is working in". */
    private fun excludedFromTake(): Set<String> = setOfNotNull(
        context.packageName, SYSTEM_UI, "android", "intentresolver",
        @Suppress("DEPRECATION") context.packageManager.resolveActivity(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), PackageManager.MATCH_DEFAULT_ONLY
        )?.activityInfo?.packageName,
    )

    /** Open [pkg] on [displayId] when its task could not be adopted (Mika's fallback path). */
    private suspend fun launchFreshOnAgent(displayId: Int, pkg: String): Boolean {
        val component = context.packageManager.getLaunchIntentForPackage(pkg)?.component ?: return false
        val r = runCatching {
            withContext(Dispatchers.IO) { shizuku.exec("am start --display $displayId -n ${component.flattenToShortString()}", 15_000) }
        }.getOrNull() ?: return false
        if (r.code != 0 || r.output.contains("Error") || (r.output.contains("Status:") && !r.output.contains("Status: ok"))) return false
        // Confirm the package actually reached the agent screen; am start can exit 0 without starting anything.
        return runCatching {
            repeat(20) {
                if (tasks().any { it.displayId == displayId && it.packageName == pkg }) return@runCatching true
                delay(150)
            }
            false
        }.getOrDefault(false)
    }

    /** Main-screen state before an agent-screen action, for [pullBack]. */
    class Watch internal constructor(internal val topBefore: Int?, internal val since: Long)

    suspend fun watch(sessionId: String): Watch? {
        if (current(sessionId) == null) return null
        return Watch(tasks().firstOrNull { it.displayId == Display.DEFAULT_DISPLAY }?.taskId, SystemClock.elapsedRealtime())
    }

    /**
     * An app the action opened on the user's screen (a payment app opened from a button) is moved back
     * to the agent screen; only moved, never reopened, so the app that opened it stays its caller.
     * A system chooser stays with the user. Checked now and, in the background, until 3 s after the action.
     * Returns a model-facing note, or null.
     */
    suspend fun pullBack(sessionId: String, w: Watch?): String? {
        w ?: return null
        check(sessionId, w)?.let { return it }
        scope.launch {
            while (SystemClock.elapsedRealtime() - w.since < SPILL_WINDOW_MS) {
                delay(500)
                if (check(sessionId, w) != null) break
            }
        }
        return null
    }

    private suspend fun check(sessionId: String, w: Watch): String? {
        val s = slots[key(sessionId)] ?: return null
        // The user clicked something on their own screen meanwhile: what opened there is theirs.
        if (DshAccessibilityService.lastMainClickAt > w.since) return null
        val t = TaskRow.spilled(tasks(), w.topBefore, setOf(context.packageName, SYSTEM_UI), s.handedOver?.taskId) ?: return null
        val label = label(t.packageName)
        if (TaskRow.isChooser(t)) return "A system chooser (\"open with…\") appeared on the user's screen; ask the user to pick an app there."
        if (!move(t.taskId, s.displayId)) return null
        mute(sessionId, t.packageName)
        return "$label (${t.packageName}) opened on the user's screen after this action and was moved back to the agent screen."
    }

    fun label(pkg: String): String = runCatching { context.packageManager.getApplicationLabel(context.packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    // ---- frames --------------------------------------------------------------------------------

    /** Latest frame as JPEG ([maxWidth] 0 = full size), or null. */
    suspend fun frame(displayId: Int, maxWidth: Int = 0): ByteArray? {
        slots.values.firstOrNull { it.displayId == displayId }?.agentDisplay?.let { return it.latestJpeg(maxWidth) }
        return runCatching { withContext(Dispatchers.IO) { shizuku.service().captureDisplay(displayId, maxWidth) } }.getOrNull()
    }

    /** An app window is there but two frames 300 ms apart are all black: a protected (FLAG_SECURE) page. */
    suspend fun showsProtected(displayId: Int): Boolean {
        if (runCatching { DshAccessibilityService.instance?.snapshot(displayId)?.packageName }.getOrNull() == null) return false
        slots.values.firstOrNull { it.displayId == displayId }?.agentDisplay?.let { local ->
            if (!local.isBlack()) return false
            delay(300)
            return local.isBlack()
        }
        suspend fun blank() = runCatching { withContext(Dispatchers.IO) { shizuku.service().frameBlank(displayId) } }.getOrDefault(-1) == 1
        if (!blank()) return false
        delay(300)
        return blank()
    }

    // ---- manual user input (the apply-control PiP) ----------------------------------------------

    /**
     * What happened when the user tried to type into the agent screen. The UI turns NoFocus and
     * Failed into actionable hints; the model never calls this path.
     */
    enum class InputOutcome { Ok, NotInControl, NoAccessibility, NoFocus, Failed }

    /**
     * Touch at normalised coordinates (0..1) from the PiP. Uses the accessibility gesture first
     * (works on the virtual display on current Android versions), then the shell's `input` (which
     * targets the display explicitly) as a fallback. Only called while the user holds control.
     */
    suspend fun userTap(displayId: Int, nx: Float, ny: Float): Boolean {
        val m = displayMetrics(displayId) ?: return false
        val x = (nx.coerceIn(0f, 1f) * m.widthPixels).toInt()
        val y = (ny.coerceIn(0f, 1f) * m.heightPixels).toInt()
        val svc = DshAccessibilityService.instance
        if (svc != null && runCatching { svc.tap(x.toFloat(), y.toFloat(), 60, displayId) }.getOrDefault(false)) return true
        return runCatching { withContext(Dispatchers.IO) { shizuku.exec("input -d $displayId tap $x $y", 10_000).code == 0 } }.getOrDefault(false)
    }

    /** Drag at normalised coordinates from the PiP (same transport rules as [userTap]). */
    suspend fun userSwipe(displayId: Int, nx1: Float, ny1: Float, nx2: Float, ny2: Float, durationMs: Long = 300): Boolean {
        val m = displayMetrics(displayId) ?: return false
        val x1 = (nx1.coerceIn(0f, 1f) * m.widthPixels).toInt()
        val y1 = (ny1.coerceIn(0f, 1f) * m.heightPixels).toInt()
        val x2 = (nx2.coerceIn(0f, 1f) * m.widthPixels).toInt()
        val y2 = (ny2.coerceIn(0f, 1f) * m.heightPixels).toInt()
        val svc = DshAccessibilityService.instance
        if (svc != null && runCatching { svc.swipe(x1.toFloat(), y1.toFloat(), x2.toFloat(), y2.toFloat(), durationMs, displayId) }.getOrDefault(false)) return true
        return runCatching {
            withContext(Dispatchers.IO) { shizuku.exec("input -d $displayId swipe $x1 $y1 $x2 $y2 ${durationMs.toInt()}", 10_000).code == 0 }
        }.getOrDefault(false)
    }

    /** Back on the agent screen (the PiP's back control). Only the virtual display receives it. */
    suspend fun userBack(displayId: Int): Boolean = runCatching {
        withContext(Dispatchers.IO) { shizuku.exec("input -d $displayId keyevent 4", 10_000).code == 0 }
    }.getOrDefault(false)

    /**
     * Type into the focused editable field of the agent screen. [append] is false for the PiP's
     * explicit "type" action so the submitted text matches exactly what the user entered.
     */
    suspend fun userType(displayId: Int, text: String): InputOutcome {
        if (text.isEmpty()) return InputOutcome.Failed
        val svc = DshAccessibilityService.instance ?: return InputOutcome.NoAccessibility
        val target = runCatching {
            svc.snapshot(displayId).nodes.firstOrNull { it.isEditable && it.isFocused }
        }.getOrNull() ?: return InputOutcome.NoFocus
        return if (textInput.type(svc, target, text, append = false, displayId = displayId) != null) InputOutcome.Ok else InputOutcome.Failed
    }

    @Suppress("DEPRECATION")
    private fun displayMetrics(displayId: Int): DisplayMetrics? {
        val dm = context.getSystemService(DisplayManager::class.java) ?: return null
        val d = dm.getDisplay(displayId) ?: return null
        return DisplayMetrics().also { d.getRealMetrics(it) }
    }

    /** A real window on the agent display so screenshots include the time/battery bar. */
    private suspend fun attachStatusBar(displayId: Int, display: AgentDisplay?): StatusBarWindow? {
        val m = displayMetrics(displayId) ?: return null
        // WindowManager.addView/removeView must run on the main thread; tools call ensure() from a
        // worker. Mika-dev notes the same constraint (RunPhoneStage.kt: status bar attach on Main).
        return withContext(Dispatchers.Main.immediate) {
            StatusBarWindows.attach(
                context, displayId, m.widthPixels, m.heightPixels,
                // Mirror the real status bar icons from the main display. Only capture while DSH
                // itself is in front: then the ball/card are hidden and the main status bar is the
                // system bar (not another app's edge-to-edge header that would pollute the mask).
                mirror = {
                    val a11y = DshAccessibilityService.instance
                    if (a11y != null && a11y.packageOn(Display.DEFAULT_DISPLAY) == context.packageName) a11y.rawScreenshot() else null
                },
                // Tint dark on light app content, white on dark, matching a real status bar.
                topLuma = { barHeight -> display?.topLuma(barHeight) ?: 128 },
            )
        }
    }

    internal companion object {
        const val TAG = "AgentScreen"
        const val IDLE_MS = 10 * 60_000L
        const val TICK_MS = 5_000L
        const val MUTE_PENDING = "mute_pending"
        const val DEGRADED = "degraded"
        const val SPILL_WINDOW_MS = 3_000L
        const val SYSTEM_UI = "com.android.systemui"

        /**
         * Idle release is suppressed while DSH is in front, and also for a screen that still holds a
         * task moved from the user's main screen ([ownsUserTask]): handing that task back to display 0
         * makes Android bring it to the front (over DSH/PiP while foreground, or over whatever the
         * user is doing when DSH is backgrounded). Those screens keep their task until the user
         * explicitly hands it back (present_to_user / stop / release); pending permissions are held
         * the same way.
         */
        fun idleReleaseDue(now: Long, lastUsed: Long, holds: Int, appForeground: Boolean, ownsUserTask: Boolean = false): Boolean =
            !appForeground && !ownsUserTask && holds == 0 && now - lastUsed > IDLE_MS

        /** The reason for the app (Doctor, diagnostics, logs): the service's own, else the call's exception. */
        fun createFailure(serviceReason: String?, callError: Throwable?): String = when {
            !serviceReason.isNullOrBlank() -> serviceReason
            callError != null -> io.github.jackwener.dsh.core.platform.ShellIdentity.describe(callError)
            else -> "the Shizuku service returned no display and no reason"
        }

        /** Display.getState values in which the agent display shows nothing (a virtual display does not doze, so dozing counts as off). */
        fun displayOff(state: Int) = state == Display.STATE_OFF || state == Display.STATE_DOZE || state == Display.STATE_DOZE_SUSPEND

        /**
         * Whether a new display would be on. A trusted one gets its own display (power) group from Android 13, which
         * starts awake; before that, or untrusted (#60, no OWN_DISPLAY_GROUP), it shares the main screen's, so while the
         * user's screen is off a new one would be off as well. [ownGroup]: what the current display had (null: unknown,
         * then assumed from [sdk]); the new one gets the same kind.
         */
        fun shouldRecreate(sdk: Int, mainState: Int, ownGroup: Boolean? = null) = (ownGroup ?: (sdk >= 33)) || !displayOff(mainState)

        /** [stored] ("fingerprint\treason", see flagsOf) when it was recorded on this build [fingerprint]. */
        fun degradedFromPrefs(stored: String?, fingerprint: String): String? {
            val p = stored?.split('\t', limit = 2)?.takeIf { it.size == 2 } ?: return null
            return p[1].takeIf { p[0] == fingerprint.replace('\t', ' ') && it.isNotBlank() }
        }

        /** The apps to carry over from [displayId], oldest first so the most recent ends on top. */
        fun carryOver(rows: List<TaskRow>, displayId: Int): List<TaskRow> =
            rows.filter { it.displayId == displayId && it.standard && it.packageName.isNotEmpty() }.reversed()

        /** Model-facing note after the display was recreated. */
        fun recoveredNote(labels: List<String>): String = "The agent screen had been turned off by Android after a long idle period and was recreated" +
            (if (labels.isEmpty()) "; nothing was open on it, so open the app again with app_launch." else " with ${labels.joinToString(", ")} back on it; it may have reloaded, so check its state.")

        /** The agent_display_off error for the model: what happened and what it can do without ending the task. */
        fun offMessage(reason: String?, mainOff: Boolean = false): String = "The agent screen is turned off" +
            (if (mainOff) " because the phone's screen is off (on this device it follows the main screen)"
            else " (Android switched it off after a long idle period) and could not be recreated" + (reason?.let { ": $it" } ?: "")) +
            ". Nothing was done on it. Try the call again in a moment; if it keeps failing, tell the user (restarting DSH brings the agent screen back) " +
            "or pass screen: \"main\" to work on the user's screen."

        /** Model-facing note when the call falls back to the user's screen. */
        fun failureNote(reason: String?): String = "Working on the user's screen: the agent screen could not be created on this device" +
            (reason?.let { " (后台屏创建失败：$it). Mention this reason to the user once if they wonder why their own screen is used" } ?: "") + "."
    }
}

/** An ordinary task for [pkg] on an agent display, plus the conversation that owns that display. */
data class AgentTaskOwner(val sessionId: String, val task: TaskRow)

/**
 * Which conversation owns an ordinary task for [pkg] on an agent display. Used to stop two
 * conversations from launching/taking the same app and fighting over it (2026-12-15 斗地主 42c+7f15).
 * Pure so ownership decisions can be unit-tested without a phone.
 */
internal fun agentTaskOwnerOf(pkg: String, rows: List<TaskRow>, displayOwners: Map<Int, String>): AgentTaskOwner? {
    if (displayOwners.isEmpty()) return null
    return rows.firstNotNullOfOrNull { row ->
        if (row.packageName == pkg && row.standard && !TaskRow.isChooser(row)) {
            displayOwners[row.displayId]?.let { AgentTaskOwner(it, row) }
        } else null
    }
}
