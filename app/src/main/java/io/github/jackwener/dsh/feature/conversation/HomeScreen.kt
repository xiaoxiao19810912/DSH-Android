package io.github.jackwener.dsh.feature.conversation

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import io.github.jackwener.dsh.core.designsystem.LocalReducedMotion
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.github.jackwener.dsh.R
import io.github.jackwener.dsh.core.data.Settings
import io.github.jackwener.dsh.core.designsystem.Dsh
import io.github.jackwener.dsh.core.designsystem.DshType
import io.github.jackwener.dsh.core.designsystem.IconBtn
import io.github.jackwener.dsh.core.designsystem.Segmented
import io.github.jackwener.dsh.core.designsystem.Tag
import io.github.jackwener.dsh.core.designsystem.Tone
import io.github.jackwener.dsh.core.designsystem.Whale
import io.github.jackwener.dsh.core.session.Conversation
import io.github.jackwener.dsh.core.session.SessionLive
import io.github.jackwener.dsh.feature.trajectory.TrajectoryView
import kotlinx.coroutines.launch

/**
 * The single home screen: the conversation, with the dsh sidebar as a modal drawer and a
 * 对话 / 轨迹 toggle for the same session.
 */
@Composable
fun HomeScreen(vm: HomeViewModel, onSettings: (String?) -> Unit, onAutomation: () -> Unit) {
    val c = Dsh.colors
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val sessions by vm.sessions.collectAsStateWithLifecycle()
    val status by vm.rowStatus.collectAsStateWithLifecycle()
    val currentId by vm.currentId.collectAsStateWithLifecycle()
    // Transient layers close before Back leaves home (BackHandlerAllowlistTest): the open drawer.
    BackHandler(drawer.isOpen) { scope.launch { drawer.close() } }
    // Back in front with a conversation open (e.g. from the launcher after a background run): it is seen now.
    LifecycleResumeEffect(currentId) { vm.markSeen(); onPauseOrDispose {} }
    // Leaving the app: the floating ball / quick panel continues this conversation (#83); a new empty one is nothing to continue.
    val context = androidx.compose.ui.platform.LocalContext.current
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        io.github.jackwener.dsh.core.session.PanelSession.leftApp(context, vm.id.takeIf { !vm.conversation.value.isEmpty })
    }
    ModalNavigationDrawer(
        drawerState = drawer,
        scrimColor = c.scrim,
        drawerContent = {
            ModalDrawerSheet(Modifier.width(300.dp), drawerShape = RoundedCornerShape(topEnd = 20.dp, bottomEnd = 20.dp),
                drawerContainerColor = c.sidebar, drawerTonalElevation = 0.dp, windowInsets = androidx.compose.foundation.layout.WindowInsets(0)) {
                SessionDrawer(
                    sessions, status, currentId,
                    onNew = { vm.newSession(null); scope.launch { drawer.close() } },
                    onOpen = { vm.open(it); scope.launch { drawer.close() } },
                    onAutomation = { scope.launch { drawer.close() }; onAutomation() },
                    onSettings = { section -> scope.launch { drawer.close() }; onSettings(section) },
                    onClose = { scope.launch { drawer.close() } },
                    onRename = vm::rename, onPin = vm::pin, onMute = vm::mute, onArchive = vm::archive, onDelete = vm::delete,
                    workspace = {
                        val ws by vm.workspace.collectAsStateWithLifecycle()
                        val hosts by vm.hosts.collectAsStateWithLifecycle()
                        val states by vm.remoteStates.collectAsStateWithLifecycle()
                        WorkspaceSwitcher(ws, hosts, states, onSelect = { vm.setWorkspace(it) },
                            onManage = { scope.launch { drawer.close() }; onSettings("Remote") })
                    },
                )
            }
        },
    ) {
        ConversationPane(vm, onMenu = { scope.launch { drawer.open() } }, onSettings = onSettings, onAutomation = onAutomation)
    }
}

@Composable
private fun ConversationPane(vm: HomeViewModel, onMenu: () -> Unit, onSettings: (String?) -> Unit, onAutomation: () -> Unit) {
    val c = Dsh.colors
    val live by vm.live.collectAsStateWithLifecycle()
    val conv by vm.conversation.collectAsStateWithLifecycle()
    val settings by vm.settings.collectAsStateWithLifecycle()
    val view by vm.view.collectAsStateWithLifecycle()
    val prefill by vm.prefill.collectAsStateWithLifecycle()
    val lineage by vm.lineage.collectAsStateWithLifecycle()
    val listenReq by vm.listenRequest.collectAsStateWithLifecycle()
    val listenTarget by vm.listenTarget.collectAsStateWithLifecycle()
    val focusReq by vm.focusRequest.collectAsStateWithLifecycle()
    val composer = rememberComposerState(live.sessionId)
    LaunchedEffect(focusReq) { if (focusReq > 0) composer.focusRequest++ }
    // 编辑 / 重试 / 从这里分叉 (#2): each makes a new conversation (dsh's fork), shown right away.
    val actions = remember(vm, composer) {
        MessageActions(
            onEdit = { u -> u.messageId?.let { composer.edit(EditTarget(it, u.attachments), u.text) } },
            onRetry = { u -> u.messageId?.let { vm.resend(it, io.github.jackwener.dsh.core.session.ForkKind.Retry, u.text, emptyList(), u.attachments) } },
            onFork = { turns, t -> vm.fork(io.github.jackwener.dsh.core.session.Forks.nextMessageId(turns, t)) },
        )
    }
    LaunchedEffect(prefill, live.sessionId) {
        if (live.sessionId == vm.id) prefill?.let { composer.text = it; vm.prefill.value = null }
    }
    val empty = conv.isEmpty && !live.running && !live.runningCommand
    // …and 轨迹, a view of the same session (not a page): Back returns to 对话.
    BackHandler(view == SessionView.Trajectory) { vm.view.value = SessionView.Chat }
    // While the run waits on the user (approval / question / permission / takeover card) nothing is
    // happening, so stop the "working" animations: the UI settles to idle, which also lets
    // accessibility services and UI automation read the card's buttons.
    val waitingOnUser = live.approval != null || live.question != null || live.permission != null || live.takeover != null
    CompositionLocalProvider(LocalReducedMotion provides (LocalReducedMotion.current || waitingOnUser)) {
    Column(Modifier.fillMaxSize().background(c.bgBase).statusBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(52.dp).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconBtn(R.drawable.dsw_panel_left_outline, onMenu, size = 40.dp, iconSize = 18.dp, tint = c.labelPrimary, contentDescription = stringResource(R.string.open_sidebar))
            Text(if (empty) "" else live.title.ifBlank { conv.turns.firstOrNull()?.user?.text?.lineSequence()?.firstOrNull() ?: stringResource(R.string.new_session) },
                Modifier.weight(1f).padding(horizontal = 4.dp), style = DshType.s14m, color = c.labelPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            // Remote mode (#51): which computer this conversation runs on, and its link.
            val remote by vm.remote.collectAsStateWithLifecycle()
            remote?.let { RemoteBadge(it, onDisconnect = { vm.disconnectRemote() }, onHostSettings = { onSettings("Remote") }) }
            // 对话 / 轨迹: one icon toggle instead of a segmented control, so the title keeps its room at 360 dp.
            if (!empty) {
                val traj = view == SessionView.Trajectory
                IconBtn(if (traj) R.drawable.dsw_flat_list_outline else R.drawable.dsw_inspect_outline,
                    { vm.view.value = if (traj) SessionView.Chat else SessionView.Trajectory }, size = 40.dp, iconSize = 18.dp,
                    tint = if (traj) c.labelPrimary else c.labelSecondary,
                    contentDescription = stringResource(if (traj) R.string.view_chat else R.string.view_trajectory))
            }
            // Nothing to leave on the empty home, so no 新会话 there.
            if (!empty) IconBtn(R.drawable.dsw_new_chat_outline, { vm.newSession(null) }, size = 40.dp, iconSize = 18.dp, tint = c.labelPrimary, contentDescription = stringResource(R.string.new_session))
        }
        val agentDisplay by vm.agentDisplay.collectAsStateWithLifecycle()
        val screenControl by vm.screenControlState.collectAsStateWithLifecycle()
        // Each conversation's list position and tail-following outlive 轨迹 and switching away (#76).
        val streams = rememberSaveableStateHolder()
        Box(Modifier.weight(1f).fillMaxWidth()) {
            AnimatedContent(Triple(view, empty, live.sessionId), transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "pane") { (v, isEmpty, sid) ->
                when {
                    v == SessionView.Trajectory -> TrajectoryView(vm)
                    isEmpty -> EmptyHero(vm, composer, settings, live, conv, onAutomation, onSettings, listenReq, listenTarget)
                    // One list state per session, so positions never leak across sessions.
                    else -> streams.SaveableStateProvider("chat/$sid") {
                        // Freeze outgoing pane's snapshot during crossfade so switching sessions never overwrites its saved scroll state (#76).
                        var snap by remember { mutableStateOf(Triple(conv, live, lineage)) }
                        if (live.sessionId == sid) snap = Triple(conv, live, lineage)
                        val (paneConv, paneLive, paneLineage) = snap
                        ChatStream(paneConv, paneLive, settings.workDetails, rememberLazyListState(), onInspect = vm::inspect, onRetry = vm::retry, onContinue = { vm.continueTask() }, onOpenSettings = { onSettings(it) }, modifier = Modifier.fillMaxSize(),
                            // A computer's stock dsh has no fork (android/session/fork, #51): no 编辑 / 重试 / 分叉 there.
                            actions = actions.takeIf { paneLive.hostId == null }, lineage = paneLineage, onOpenSession = vm::open)
                    }
                }
            }
            if (view == SessionView.Chat) agentDisplay?.let { AgentPip(vm, it, screenControl, Modifier.fillMaxSize()) }
        }
        if (!empty && view == SessionView.Chat) BottomDock(vm, composer, settings, live, conv, onAutomation, onSettings, listenReq, listenTarget)
        else if (view == SessionView.Trajectory) {
            // Trajectory has no composer: keep the run stoppable from here.
            if (live.running) Box(Modifier.fillMaxWidth().navigationBarsPadding().padding(8.dp), contentAlignment = Alignment.Center) {
                io.github.jackwener.dsh.core.designsystem.DButton(stringResource(R.string.stop_generating), { vm.stop() },
                    variant = io.github.jackwener.dsh.core.designsystem.BtnVariant.Outline, icon = R.drawable.dsw_stop_fill)
            } else Spacer(Modifier.navigationBarsPadding())
        }
    }
    }
}

/** dsh EmptyHero: centered whale + 探索未至之境 + 预览版 pill, composer below. No suggestion chips. */
@Composable
private fun EmptyHero(vm: HomeViewModel, composer: ComposerState, settings: Settings, live: SessionLive, conv: Conversation, onAutomation: () -> Unit, onSettings: (String?) -> Unit, listenRequest: Int = 0, listenTarget: String? = null) {
    val c = Dsh.colors
    Column(Modifier.fillMaxSize().imePadding().navigationBarsPadding().padding(horizontal = 8.dp).padding(bottom = 32.dp),
        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Row(Modifier.padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
            Whale(width = 34.dp)
            Spacer(Modifier.width(10.dp))
            Text(stringResource(R.string.hero_title), style = DshType.xl24.copy(fontSize = DshType.xl24.fontSize * 1.08f, fontWeight = androidx.compose.ui.text.font.FontWeight(500)),
                color = c.labelPrimary, textAlign = TextAlign.Center)
        }
        // Remote mode (#51): the new conversation runs on this computer.
        val remote by vm.remote.collectAsStateWithLifecycle()
        remote?.host?.let { h ->
            Text(stringResource(R.string.remote_hero, h.name), Modifier.padding(top = 8.dp), style = DshType.xs13, color = c.labelTertiary)
        }
        Spacer(Modifier.height(28.dp))
        ComposerSlot(vm, composer, settings, live, conv, hero = true, onAutomation = onAutomation, onManageModes = { onSettings("Modes") }, listenRequest = listenRequest, listenTarget = listenTarget)
    }
}

/** Bottom dock: [todo dock | queue dock] above the composer slot (approval ▸ permission ▸ question ▸ composer). */
@Composable
private fun BottomDock(vm: HomeViewModel, composer: ComposerState, settings: Settings, live: SessionLive, conv: Conversation, onAutomation: () -> Unit, onSettings: (String?) -> Unit, listenRequest: Int = 0, listenTarget: String? = null) {
    Column(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().padding(bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (live.running) TodoDock(conv.todos, writtenThisTurn = conv.turns.lastOrNull()?.let { it.status == io.github.jackwener.dsh.core.session.TurnStatus.Running && it.todos != null } == true)
        QueueDock(live.queue, onEdit = { q -> vm.removeQueued(q.id); composer.text = q.text }, onDelete = { vm.removeQueued(it.id) }, onSendNow = { vm.sendQueuedNow(it.id) })
        Box(Modifier.padding(horizontal = 8.dp)) { ComposerSlot(vm, composer, settings, live, conv, hero = false, onAutomation = onAutomation, onManageModes = { onSettings("Modes") },
            onPrices = { onSettings("Model") }, listenRequest = listenRequest, listenTarget = listenTarget) }
    }
}

/** First non-null wins: permission card, approval card, question card, composer. */
@Composable
fun ComposerSlot(vm: ConversationController, composer: ComposerState, settings: Settings, live: SessionLive, conv: Conversation, hero: Boolean,
                 onAutomation: (() -> Unit)? = null, showChips: Boolean = true, canSendEmpty: Boolean = false,
                 prepare: (String) -> String = { it }, onManageModes: (() -> Unit)? = null,
                 /** Bumped by a voice summon (assistant gesture, ball long-press): start listening. */
                 listenRequest: Int = 0,
                 /** Session the voice summon is for; null = any (QuickActivity's own single composer). */
                 listenTarget: String? = null,
                 /** 用量 → 设置价格 (#91): opens 设置 → 模型服务; null = not offered. */
                 onPrices: (() -> Unit)? = null) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val modelChangePending by vm.modelChangePending.collectAsStateWithLifecycle()
    val model by vm.model.collectAsStateWithLifecycle()
    // Models only the engine's directory lists (a plugin's adapters): the composer's menu shows them read-only.
    val engineProviders by vm.engineModels.collectAsStateWithLifecycle()
    val pluginCommands by vm.pluginCommands.collectAsStateWithLifecycle()
    val remote by vm.remote.collectAsStateWithLifecycle()
    // 工作目录 (#76, #92): a folder in DSH, or on shared storage (internal storage, SD card) with all-files access,
    // picked in the system folder picker.
    val workingDirectory by vm.workingDirectory.collectAsStateWithLifecycle()
    val home = remember { io.github.jackwener.dsh.core.platform.Workspace.home(context) }
    val toast = { res: Int -> android.widget.Toast.makeText(context, res, android.widget.Toast.LENGTH_LONG).show() }
    val applyFolder = { dir: java.io.File ->
        // Unreadable even with access: e.g. another app's Android/data.
        if (!dir.isDirectory || !dir.canRead()) toast(R.string.workdir_unreadable)
        else vm.setWorkingDirectory(dir.path) { ok -> if (!ok) toast(R.string.workdir_failed) }
    }
    // A shared-storage folder waiting for all-files access (kept across the trip to the settings page).
    var awaitingAccess by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    val requestAccess = rememberAllFilesAccessRequest { granted ->
        val path = awaitingAccess
        if (granted && path != null) { awaitingAccess = null; applyFolder(java.io.File(path)) }
    }
    val pickFolder = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        when (val picked = io.github.jackwener.dsh.core.platform.Workspace.pickedDir(context, uri)) {
            null -> toast(R.string.workdir_outside)
            is io.github.jackwener.dsh.core.platform.Workspace.PickedDir.Shared ->
                if (io.github.jackwener.dsh.core.capability.tools.hasAllFilesAccess(context)) applyFolder(picked.dir) else awaitingAccess = picked.dir.path
            else -> applyFolder(picked.dir)
        }
    }
    awaitingAccess?.let { WorkdirAccessDialog(it, onGrant = requestAccess, onDismiss = { awaitingAccess = null }) }
    val send = {
        val text = prepare(composer.outgoingText(context))
        val images = composer.images.map { it.mime to it.base64 }
        val editing = composer.editing
        composer.clear()
        // 编辑 (#2): the edited message goes to a new version of the conversation.
        if (editing != null) vm.resend(editing.messageId, io.github.jackwener.dsh.core.session.ForkKind.Edit, text, images, editing.attachments)
        else vm.send(text, images, now = settings.busySend == io.github.jackwener.dsh.core.data.BusySend.Steer)
    }
    val voice = io.github.jackwener.dsh.feature.voice.rememberVoiceInput(composer) {
        // Attachments still loading: leave the spoken text in the draft for a manual send.
        if (composer.pending == 0 && !composer.isEmpty) send()
    }
    // 用量 (#91): the conversation's tokens and estimated cost, in the "+" menu and its sheet.
    val usage by vm.usage.collectAsStateWithLifecycle()
    var usageOpen by remember { mutableStateOf(false) }
    if (usageOpen) UsageSheet(usage, settings, remote = remote != null, onPrices = onPrices, onDismiss = { usageOpen = false })
    val cardShown = live.takeover != null || live.permission != null || live.approval != null || live.question != null
    // A summon can land just before the panel switches to its recent session (a new composer, so a new
    // VoiceInput): a request taken in the last moment is replayed on the new one.
    // Only the session the request names may consume it. The outgoing composer never starts a
    // request meant for the fresh one (no double start / recognizer busy), and a leftover request
    // from an older session never auto-listens when Ask or 新对话 opens another session.
    var handled by remember(live.sessionId) { mutableIntStateOf(0) }
    var handledAt by remember(live.sessionId) { mutableLongStateOf(0L) }
    val listensForThisSession = listenTarget == null || listenTarget == live.sessionId
    LaunchedEffect(listenRequest, voice, live.sessionId, listenTarget) {
        val now = android.os.SystemClock.uptimeMillis()
        val replay = listenRequest == handled && listenRequest > 0 && now - handledAt < 1500
        if (listensForThisSession && (listenRequest > handled || replay) && !cardShown) { if (!replay) handledAt = now; handled = listenRequest; voice.start() }
    }
    // Queued messages the run never sent (stopped / failed) come back into the composer.
    LaunchedEffect(live.sessionId, live.restoredDraft) {
        val draft = live.restoredDraft ?: return@LaunchedEffect
        composer.text = listOf(draft, composer.text).filter { it.isNotBlank() }.joinToString("\n\n")
        vm.consumeRestoredDraft()
    }
    when {
        live.takeover != null -> TakeoverCard(live.takeover) { vm.answerTakeover(live.takeover.requestKey, it) }
        live.permission != null -> PermissionCard(live.permission) { vm.answerPermission(live.permission.requestKey, it) }
        live.approval != null -> ApprovalCard(live.approval) { vm.approve(live.approval, it) }
        live.question != null -> QuestionCard(live.question, onSubmit = { vm.answer(live.question, it) }, onSkip = { vm.skipQuestion(live.question) })
        else -> Composer(
            composer, live.running, live.preset, vm::setPreset, model.choice, settings.providers,
            engineProviders = engineProviders, onRefreshModels = vm::refreshEngineModels,
            effort = model.effort, onModel = vm::setModel, onEffort = vm::setEffort, contextTokens = conv.contextTokens,
            onSend = { voice.cancel(); send() },
            onStop = { vm.stop() },
            reasoning = model.reasoning(settings.reasoningCatalog), reasoningChoice = model.reasoningChoice, onReasoning = vm::setReasoning,
            // #53: this conversation's own model is gone; the next message runs on the default.
            modelNotice = live.model?.takeIf { model.fellBack }?.let { stringResource(R.string.session_model_gone, modelLabel(it.model), model.choice.label) },
            hero = hero,
            actions = ComposerActions(
                onNewSession = if (conv.isEmpty) null else ({ vm.newSession() }),
                onTrajectory = if (conv.isEmpty) null else ({ vm.view.value = SessionView.Trajectory }),
                onUsage = if (usage.usage.isEmpty) null else ({ usageOpen = true }),
                usageSummary = if (usage.usage.isEmpty) null else usageSummary(usage),
                onAutomation = onAutomation,
                // The folder picker browses this phone; a remote conversation starts in its host's directory (#51).
                onWorkingDirectory = if (remote != null) null else ({
                    runCatching { pickFolder.launch(io.github.jackwener.dsh.core.platform.Workspace.pickerStart(context, workingDirectory)) }
                        .onFailure { toast(R.string.workspace_no_files_app) }
                }),
                workingDirectory = workingDirectory?.takeIf { remote == null }?.let { io.github.jackwener.dsh.core.platform.Workspace.displayPath(home.path, it) },
            ),
            showChips = showChips,
            canSendEmpty = canSendEmpty,
            // A computer's dsh has no android/ext (#51): its plugins' commands are not listed here.
            pluginCommands = if (remote == null) pluginCommands else emptyList(),
            onSlash = vm::refreshPluginCommands,
            modelChangePending = modelChangePending,
            // A computer's dsh (#51) has no session modes (plugin-mode is the phone engine's).
            mode = if (remote == null) settings.mode(live.modeId) else null,
            modes = settings.allModes,
            modeLocked = !live.modeChangeable,
            onMode = vm::setMode,
            onManageModes = onManageModes,
            voice = voice,
            remoteLabel = remote?.label,
        )
    }
}
