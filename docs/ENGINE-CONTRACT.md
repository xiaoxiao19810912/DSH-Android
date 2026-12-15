# Engine ↔ App contract

The Android app (Kotlin) and the embedded dsh engine (Node 24 in process `:engine`) talk over exactly two channels. This file is the single source of truth for both sides. §5 covers the second runtime the app can drive: a computer's own dsh over SSH (remote mode).

## 1. Launch

`NodeRuntime.nativeStart(argv, stdinFd, stdoutFd, stderrFd)` (JNI, `libdshengine.so`) runs:

```
node --expose-internals <NODE_OPTIONS flags> --require <ENGINE_DIR>/node_modules/@dsh-android/bundle-android/android-env.cjs \
     <ENGINE_DIR>/node_modules/@dsh-android/bundle-android/main.mjs
```

`main.mjs` is dsh's own CLI (`@deepseek-ai/dsh/lib/bin.js --profile android`) plus the plugin bookkeeping of
[`PLUGINS-CONTRACT.md`](PLUGINS-CONTRACT.md) §1 (crash attribution, safe mode, the app layer as a `--patch` overlay,
the bundled pnpm as dsh's package manager). Arguments after it reach the booted app like bin.js's inner arguments.

`--expose-internals` replaces the `node-addon-require-builtin` native addon (js patch 02); Node rejects it in
`NODE_OPTIONS`, so it is argv-only (`EngineRuntimeEnv.nodeArgv`). stderr goes to `<filesDir>/logs/engine.log`
(previous runs rotated to `engine.log.1..3`).

**AT_SECURE.** Zygote-forked app processes run with `AT_SECURE=1`, so Node's `SafeGetenv` ignores
`NODE_OPTIONS`, `NODE_COMPILE_CACHE`, `NODE_EXTRA_CA_CERTS` and the `TMPDIR` lookup behind `os.tmpdir()` (which
then falls back to the nonexistent `/tmp`), although `process.env` still shows them. The app therefore also
passes the `NODE_OPTIONS` flags in argv, and the `android-env.cjs` preload restores `os.tmpdir()`, the compile
cache and the extra CA certificates from `process.env` (it logs `android-env: … restored …` when it acts).

Environment (set with `Os.setenv` before start):

| Var | Value |
|---|---|
| `DSH_HOME` | `<filesDir>/dsh-home` |
| `HOME` | `<filesDir>/home` (also the default workspace / cwd; the user's "DSH" folder in the system Files app, #76) |
| `TMPDIR` | `<cacheDir>/tmp` |
| `SHELL` | `/system/bin/sh` |
| `PATH` | `<filesDir>/bin:/system/bin:/system/xbin` (`files/bin/rg` → `<nativeLibraryDir>/librg.so`, `files/bin/node` → `<nativeLibraryDir>/libdshnode.so`) |
| `DSH_NODE_BIN` | `<nativeLibraryDir>/libdshnode.so`, the node launcher for engine children (pnpm, npm stdio MCP servers). Optional: the engine falls back to `$DSH_NATIVE_DIR/libdshnode.so` and exports the value it uses |
| `DSH_PLUGIN_REGISTRY`, `DSH_PLUGIN_FALLBACK_REGISTRIES`, `DSH_ANDROID_SAFE_MODE`, `DSH_MCP_*` | plugin download source, safe-mode start, MCP header secrets: [`PLUGINS-CONTRACT.md`](PLUGINS-CONTRACT.md) §1 |
| `DSH_NATIVE_DIR` | `<nativeLibraryDir>` (native addons ship there as `libdsh_pty.so`, `libdsh_flock.so`) |
| `DSH_BRIDGE_FD` | fd number of the capability socket (see §3) |
| `DEEPSEEK_API_KEY` | decrypted key (never logged); **absent** when the user has no API key (account login, or nothing yet) |
| `DSH_ANDROID_KEY_<ID>` | one per enabled third-party provider with a stored key (`<ID>` = route id upper-cased, non-alphanumerics → `_`); decrypted from Keystore-encrypted storage, never logged, never written to disk in plaintext. Named by the provider's `apiKeyEnv` in the patch layer (§1.1) |
| `DSH_ANDROID_HDR_<ID>_<HEADER>` | one per secret extra request header of an enabled provider (same mangling over `<route id>_<header name>`); stored and passed like the key. Named by the provider's `headerEnv` (§1.1) |
| `DSH_ANDROID_PACKAGE` | the app's package name (the sign-in completion page's `intent:` link) |
| `DSH_ANDROID_LOCALE` | e.g. `zh-CN` (system prompt language hint) |
| `TZ`, `DSH_ANDROID_TZ` | the device's IANA zone (`TimeZone.getDefault().id`, e.g. `Asia/Shanghai`). Node's ICU finds no zone on Android otherwise (UTC). `android-env.cjs` assigns `process.env.TZ` from `DSH_ANDROID_TZ` when the resolved zone differs, which resets ICU; drives the time context (patch 11), budget day rollover and log times. A zone change needs an engine restart. |
| `NODE_EXTRA_CA_CERTS` | `<filesDir>/certs/android-ca.pem`: `AndroidCAStore` (system minus user-disabled, plus user-installed CAs), re-exported when its digest changes |
| `NODE_COMPILE_CACHE` | `<cacheDir>/node-compile-cache` (V8 code cache) |
| `NODE_OPTIONS` | `--max-old-space-size=768`; composed only in `EngineRuntimeEnv` (app options + runtime options, de-duplicated) |
| `DSH_TELEMETRY_DISABLED` | `1` |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (+ lowercase), `NODE_USE_ENV_PROXY=1` | only when Android has a proxy for the default network (`ConnectivityManager.getDefaultProxy()`, else the `http(s).proxyHost` properties): `http://host:port`; `NO_PROXY` = Android's exclusion list verbatim + loopback. dsh's launcher (`dsh-http-proxy`) installs fetch's global dispatcher from these; Android globs such as `192.168.*` need patch 15. argv also gets `--use-env-proxy` (`NODE_USE_ENV_PROXY` itself is ignored under AT_SECURE). PAC proxies are not applied (logged). Read at engine start; a proxy change applies on the next start. Mirrors what `HttpURLConnection` (获取模型列表) uses, so the connection test and chat take the same route. |

`ENGINE_DIR` = `<filesDir>/engine/<first 16 hex chars of engine.sha256>/`, unpacked from the APK asset `engine.zip` (flat tree, **no symlinks**) when its `.installed` marker is missing; other version directories are deleted. The hash only keys the directory; it is not re-verified on the device (the APK signature covers the asset).

### 1.1 App settings layer (third-party providers)

Before every engine start the app writes `$DSH_HOME/android/app-layer.patch.yml` (atomically, only when the
text changed; `core/provider/Providers.kt` `renderProfilePatch`). The engine entry passes it to dsh as a `--patch`
overlay, the highest layer (after every bundle, the profile's `cordis.patch.yml` and `$DSH_HOME/cordis.patch.yml`).
The profile's own `cordis.patch.yml` belongs to dsh (plugin manager, config editor; PLUGINS-CONTRACT §1.2), so each
entry replaces that row's whole `config`. The app is the file's only writer (no Web settings surface runs on the
phone) and fully regenerates it; it holds no secret. Values are JSON (valid YAML). Contents:

```yaml
# Generated by DSH-Android …
- id: llm-service-lite          # mounted dormant by bundle-android (@snnh/dsh-llm-service-lite, vendored)
  config: {"providers":{"<route id>":{"displayName":"Kimi","interfaceType":"openai-chat-completions",
           "baseURL":"https://api.moonshot.cn/v1","apiKeyEnv":"DSH_ANDROID_KEY_KIMI","includeUsage":true,
           "models":[{"id":"kimi-k3","contextWindow":131072,"maxTokens":16384,"defaults":{"maxTokens":16384}}]}}}
- id: compaction-basic          # per third-party model: headroomTokens 16384 (compacts at ~75 % of 128K, not 37 %)
  config: {"modelPolicies":[{"provider":"<route id>","model":"kimi-k3","headroomTokens":16384}]}
- id: tool-web                  # only when web search is unavailable (below)
  config: {"search":false,"fetch":true,"searchTimeoutMs":60000}
- id: agent-default-model       # dsh-base's default model: the 默认模型 route (#53), for plugins' own sessions
  config: {"provider":"deepseek-account","model":"deepseek-flash","reasoningEffort":"low"}
- id: android-session-title     # 设置 → 对话标题 (#89): `disabled: true` when 自动生成对话标题 is off
  disabled: false
  config: {"provider":"kimi","model":"kimi-k3","reasoning":"lowest"}
```

`android-session-title` (bundle-android row, plugin-guard `session-title.js`) is the provider of dsh's title service
(`sessionTitle`, which also publishes the fallback title from the first words): once a conversation's first turn has
ended it asks the title model for a short title from the first user message and up to 1500 characters of the reply's
text (no reasoning, tool calls or results), through dsh-session-title-llm (60 s deadline, logged as
`session/title-llm-request`, which the app does not store). `provider` / `model` = 标题模型 (absent: the
conversation's own route); `reasoning` = `lowest` (the model's lowest level, off where it can be), `conversation` (the
conversation's level, only while following it) or one level id (falls back to the lowest if the model lacks it).
Failures only log; automation runs (`auto_…`) are not named by a model. A user rename (`android/session/title`, §2)
pins the title. dsh-base's own `session-title-llm` provider stays off (dsh-sdk-app disables it).

`agent-default-model` is the default model's route, the same as `initialize`'s (below; the level only when the stored
catalog lists it). Plugins that create sessions themselves (heartbeat, chat bots) read it through dsh's
`agentDefaultModel` service, so they run on the default, never on a model the user picked for one conversation.
(Without any row the file is just `[]`, when no provider is enabled and web search is available.) Only enabled providers with ≥ 1 model are
written; `apiKeyEnv` only when a key is stored (an open endpoint gets no credential). Each model gets its effective
`contextWindow` and output cap `maxTokens` (also `defaults.maxTokens`, sent as `max_tokens`; some vendors default to
1–4K and truncate tool calls): per-model override › provider-level override (设置 → 模型服务 「上下文窗口」「最大输出」) ›
the value `/models` reported (`context_length`, `context_window`, `max_model_len`, `max_context_length`,
`top_provider.*`, `max_completion_tokens`, …) › 131072 / 16384. Window clamped to 4096–10M; the output cap to half the
window when set by hand, a quarter otherwise; `headroomTokens` is min(16384, window/8). The composer's context ring
uses the same window and names its source.

Reasoning control (#46): without a user declaration a model's `capabilities` carry only `modalities`, and the adapter's
family table (matched on the model id) decides its levels and default level. 设置 → 模型服务 → 模型设置 「推理控制」
declares it for ids the table does not know or misreads, written into `capabilities` (js patch 22 makes a declaration
replace the family's levels and default; a `thinkingStyle` is what marks it declared, since the schema turns an absent
list into `[]`):

| 推理控制 | `capabilities` | Levels (wire) |
|---|---|---|
| 自动 | (nothing) | the family's |
| 无 | `effort: [], thinking: [], thinkingStyle: "effort_only"` | none; nothing is sent, not even a family default |
| 推理档位 | `effort: [<ticked>], thinking: [], thinkingStyle: "effort_only"` | the ticked levels (`reasoning_effort`) |
| 思考开关 | `effort: [], thinking: ["enabled","disabled"], thinkingStyle: "enable_thinking" \| "thinking"` | enabled / disabled (`enable_thinking: bool` or `thinking: {type}`) |

The composer offers exactly the levels the engine reports (`android/models/reasoning`, §2) plus 默认.
Route ids are the preset id (`kimi`, then `kimi-2`, …), never `deepseek-*`.

Protocol (#59): `interfaceType` is the provider's `api`, `openai-chat-completions` (default) or `openai-responses`
(OpenAI Responses API, `POST {baseURL}/responses`; offered for the OpenAI, Ollama, LM Studio and custom presets).
`includeUsage: true` is written for Chat Completions only (Responses reports usage itself and the adapter refuses the
flag there). On Responses the adapter sends a level as `reasoning: {effort, summary: "auto"}`; it has no thinking switch,
so the editor offers 自动 / 无 / 推理档位 only.

Provider headers (js patch 18; 设置 → 模型服务 → 高级设置, the OpenCode Go preset): `"headers":{name:value}` for
plain extra headers, `"headerEnv":{name:"DSH_ANDROID_HDR_…"}` for secret ones (a name containing key / token /
secret / auth…, or a value starting `sk-` / `Bearer`; the value lives in SecretStore and reaches the engine only as
env), `"sessionHeader":"x-opencode-session"` when the provider wants a per-conversation id (the engine sends the
first 32 hex of sha256(tag, route, session id): stable for the conversation, new per conversation, a fresh random id
for requests outside a session), and `"userAgent":"DSH-Android/<version>"` on every route (engine User-Agent
`DSH-Android/<version> deepseek-harness/<v> (+url)`). Keys are omitted when empty. 获取模型列表 and 测试 send the same
extra headers, the same User-Agent and a fresh session id.

Errors: a third-party turn that fails because the account may not use the model (403 `Model.AccessDenied`, 您无权访问,
未开通 / Ark `ModelNotOpen`, SiliconFlow 30011, an OpenAI project without access) ends with code `MODEL_NOT_AVAILABLE`
and message `llm-service-lite: model "<id>" is not available to this account: <server text>` (not retried; the app
says the model is not enabled for the account instead of blaming the key).

Web search (`web_search`, DeepSeek Messages search on every route: bundle-android pins `web.searchProvider` to
`deepseek-official`, which DeepSeek does not bill per search) needs a DeepSeek credential: `DEEPSEEK_API_KEY`, or the
account login while the session runs on `deepseek-account`. The app therefore turns the tool off when a third-party
model is selected and no API key is stored; `web_fetch` stays.

The patch layer and the `DSH_ANDROID_KEY_*` environment are read once per process: when either changes (the app
compares a fingerprint of the rendered patch + keys) the engine restarts the next time it is idle, like a route change.

## 2. SDK channel (stdin/stdout)

Unmodified dsh SDK JSON-RPC 2.0, newline-delimited (`packages/sdk/protocol`). The app is the client and handles
notifications strictly in wire order. dsh notifies `session.event`s before they are durable: after an `:engine` crash
the resumed session re-issues seqs the dead process had already sent, so the app logs each engine generation's events at
an offset past its log (`LogSeqs`), never treating a seq as a cross-generation identity.

- `initialize { cwd: HOME, provider, model, reasoningEffort, approvalRequests: true, capabilities: { userQuestions: true } }` —
  `provider` is `deepseek-official` when an API key is set, else `deepseek-account` when a DeepSeek account is signed in
  (dsh's `initializeDefaultModel` precedence: the account route only without a key), else `deepseek-official` (the engine
  still starts so the user can sign in; the app refuses prompts with "当前模型暂不可用，请登录后再试"). With a third-party model selected
  (设置 → 模型服务), `provider` is that provider's route id (§1.1), `model` its model id, and `reasoningEffort` the level
  the user picked for that model in the composer (saved per route + model), sent only while the engine's last
  `android/models/reasoning` answer lists it for the model; 默认, or a saved level the model no longer offers, omits it
  (the adapter then applies the family's default level, or nothing). dsh refuses any other level
  (`UNSUPPORTED_REASONING_EFFORT`), which would fail the route. If that route fails `initialize`, the engine is initialized on the DeepSeek route instead (so sign-in still
  works) and prompts fail with the route's error until the configuration changes. The app reads
  `account/state`, then `android/models/reasoning` (below), before `initialize`. A route change (provider, model or effort) re-sends `initialize` while no SDK
  session is open in the process (patch-free: the server just replaces its route), otherwise restarts the idle engine.
  This route is the **default** (设置 → 模型服务 → 新会话的默认模型): each conversation then runs on its own model,
  sent with `android/session/model` (below).
- `android/models/reasoning { models: [{ provider, model }] }` → `{ models: [{ provider, model, efforts: [{ id, name }],
  defaultEffort? } | { provider, model, error }] }` (plugin-guard, through patch 10; #46): each third-party model's
  reasoning selector as dsh's llm runtime resolves it (`resolveModelInfo` → the adapter's family table or the profile's
  declaration, §1.1): the levels `initialize` accepts, the adapter's labels, the level applied when none is sent.
  `efforts: []` = no reasoning control. Works before `initialize`. The app sends it after every engine start for all
  enabled third-party models and stores the answer; the composer's 推理强度 section lists exactly these levels plus
  默认 (none when `efforts` is empty or the engine has not answered yet).
- `android/models/list` → `{ providers: [{ id, name?, models: [{ id, name?, description?, inputModalities? }] }] }` (plugin-guard,
  `engine-models.js`; #97): every provider route registered in dsh's `llm` service, in registration order, with what
  its adapter lists now (`llm.listModels`, asked in parallel, 20 s per route; a route that cannot list answers
  `models: []`). Includes the DeepSeek routes and the app's own providers; the app shows only the others (routes a
  plugin registered with `registerAdapter` / `registerModelDiscovery`) as read-only sections after its own providers.
  Asked after every engine start (not awaited) and whenever the model menu opens; the last answer is stored
  (`Settings.engineCatalog`). For a route with no app provider entry the directory decides availability: listed =
  available, route listed without the model = gone (the conversation falls back), no answer / `models: []` = unknown,
  kept. Such a model is routed by `android/session/model` with no effort; it gets images unless its `inputModalities` omit `image`.
- `session/prompt`, `session/resume`, `shutdown`. There is no per-session cancel: stopping a run stops the engine.
  `session/prompt` creates a session the process does not have open; one stored by an earlier engine process must be
  `session/resume`d first (the app does that once per generation for a conversation with logged engine events),
  else dsh refuses with `session "<id>" already exists`. The app answers that refusal (a session whose events never
  reached it) with `session/resume` and the prompt again (#57, js/test/session-open-engine.test.mjs). A deleted
  conversation's id is never sent again: the engine keeps its log.
  `session/prompt` also accepts dsh's optional `timeZone` (UTC or IANA Area/Location); the app does not send it, so
  the engine samples its process `TZ` (`android-env.cjs` applies `DSH_ANDROID_TZ`). dsh 0.3.0 provides this
  natively; patch 11 is retired. Each request carries a
  `dsh-time-context` reading (date, time, zone, elapsed time) so relative requests ("tomorrow 7:00") resolve.
  `session/prompt` takes an optional `mode: 'followup' | 'steer'` (patch 21; default `followup`, dsh's own: a new turn
  after the running one). **插话发送 / 立即发送 send `mode: 'steer'` while the session runs**: dsh's `Agent.steer` puts
  the message into the running turn, claimed at its next step boundary (after the current tool calls finish, before
  the next model request), where it is logged as the turn's next `user/message` (`data.id` = the returned
  `messageId`). The result is `{ messageId, delivery: 'step' | 'turn' }`: `turn` when the session was idle (a new
  turn, as `followup`). A steer that arrives as the turn is ending runs as the next turn, with no idle gap; one left
  unclaimed by a failed turn runs right after it as a turn of its own. The app
  shows the message at once as pending and replaces it with the logged `user/message`; if the request fails it
  moves to the app-side queue (sent after the turn). `session/resume` drops input the dead process never claimed;
  the app hands undelivered steers back to the composer (stop, failure) or queues them (engine-loss continuation).
- `android/session/permission { sessionId, preset: 'read-only' | 'workspace-write' | 'danger-full-access' | null }` → `{}`
  (plugin-guard, through patch 10). **The app sends it before each `session/prompt` and whenever the user changes the
  conversation's permission mode** (`PermissionPreset.id`; `null` forgets it). With it the engine refuses actions that
  need approval up front in 仅可查看 and tells the model the mode is why (instead of "the user rejected tool …"), and
  auto-allows `write`/`edit` inside `HOME`/`TMPDIR` in the other modes. Until the app sends it the engine treats the
  mode as unknown: those writes still ask, and a refusal says "declined, or the mode is 仅可查看".
- `android/session/title { sessionId, title }` → `{ applied }` (plugin-guard `session-title.js`, #89): 重命名 while the
  engine runs. dsh's user title pins the conversation (a title call still waiting is dropped); `applied: false` when
  this process does not hold the conversation. The app keeps its own record either way (`app/title` event: engine
  `session/title` events never replace a title the user set).
- `android/session/fork { sessionId, childSessionId, beforeMessageId? }` → `{ sessionId, inherited, closers }`
  (plugin-guard `session-fork.js`, through patch 10; #2): 编辑 / 重试 / 从这里分叉. dsh models no session tree, only
  boundary forks (the Web host's `session/fork`): the child is a new ordinary session seeded with an exact prefix of the
  source's log by dsh-session's `buildForkSeed` (copied events, a `session/end-seed` marker, and for a cut inside a turn
  synthetic `forked` tool results and step/turn closers), validated like a live Session and written straight to dsh's
  session store (`sessionPersistence.create` + append + flush, as dsh-deepseek-chat-import stores a session). It is
  not opened: the app's next `session/prompt` on it is refused as `already exists` until it is `session/resume`d, like
  a session of an earlier engine process (the app resumes it because it logged its copy of the prefix). The source is
  read live (flushed first) or from the store, and is never changed. The cut: `beforeMessageId` = the `id` of a human
  `user/message` (`source.kind: 'user'`); the child keeps everything before the turn that message opened and before
  the `agent/inbox/spliced` that queued it, or, for a message steered into a running turn, everything before the
  message. Without it the child keeps the whole log. `inherited` = source events copied (0: nothing stored, the app's
  prompt creates the child); `closers` = the child's synthetic events after the marker, which the app logs after its
  copy. Errors: unknown source or message, `childSessionId` already exists.
  **App side** (`SessionStore.resend` / `fork`, `core/session/Forks.kt`): refused while the source runs. The app copies
  its own log up to the same cut (`Forks.cut`, the same rule over its log) into a new row (`sessions.forkOf`,
  `forkKind`: `edit` | `retry` | `fork`; preset, mode, model, mute copied; never an automation run: a fork of an
  `auto_…` run is the user's own conversation), shows it at once, resumes the source if an earlier engine process had
  it open (dsh migrates and repairs a stored log on resume), then calls the method (skipped when the copy holds no
  engine event). 编辑 / 重试 then send the edited / same text with the original message's attachments as dsh stored
  them (`{ type: 'image' | 'file', attachment }` blocks, accepted by `session/prompt` as they are) plus any new images.
  An edit or retry stands in for its source in the session list while it is not archived or deleted; both show a
  line linking to the other. A failed fork discards the new row and goes back to the source (the edited text returns
  to its composer).
- `session/working-directory/set { sessionId, path }` → `{ cwd }` (dsh 0.2.2, #76): 工作目录 in the composer (a folder of
  HOME picked in the system folder picker through the app's documents provider, or one on shared storage). dsh keeps it per session in the log
  (dsh 0.2.2: `working-directory/change`; dsh 0.3.0+: `workspace-root/change`; `Projection` and `SessionStore` accept both so old logs and resumed sessions keep their folder) and tells the model with a `user/message` `source { kind: 'working-directory' }` at its next
  step (the chat shows it as a quiet 工作目录 line). dsh 0.2.2 also had an agent `working_directory` tool; dsh 0.3.0 removed that tool, so the app's `session/working-directory/set` and the session's restored `workspace-root` remain the way to change it. A
  conversation the engine does not have yet gets it right before its first `session/prompt` (after `android/session/model`).
  #92: the folder may also be on shared storage (`com.android.externalstorage.documents` tree URIs mapped to real paths:
  `primary:` → `/storage/emulated/0`, `<uuid>:` → `/storage/<uuid>`), which needs all-files access; HOME, `DSH_HOME` and
  `TMPDIR` stay in app storage. Before every `session/prompt` the app checks the conversation's directory and, when it is
  unreachable (no all-files access, SD card out, folder gone), records an `app/error` `kind: 'workdir'` instead of
  prompting: dsh's `ensure` would otherwise move the session back to HOME in its log and lose the user's choice.
- `android/reasoning/translate { text, targetLanguage }` → `{ text, provider }` | `{ error: { code, message } }`
  (plugin-guard `translate.js`, row `android-translate`, #15): 翻译 under an expanded 思考 row. dsh's `translator`
  service (`@deepseek-ai/dsh-experimental-translator`, row `translator`) sends the text to Bing's anonymous Edge endpoint,
  else Google's when Bing cannot be reached (no key, no model call, no session records); text over its 4000-character
  request limit goes in paragraph / line pieces. `targetLanguage` is the UI language (`zh-Hans`, `zh-Hant`, `en`, `ru`, …).
  `code` is dsh's `TranslationErrorCode` (`TRANSLATION_REQUEST_FAILED` / `_TIMEOUT` / `_HTTP_ERROR`: unreachable;
  `_INVALID_RESPONSE`: unreadable answer). The app sends it on the control channel (never restarts a running engine),
  keeps results per text and language for the process, and offers 翻译 only when the text's dominant script is not the
  UI language's (DeepSeek's Chinese reasoning for a Chinese UI has none). dsh's own consumer
  (`dsh-experimental-client-ui-cot-translation`, a web-client Remote) is pruned.
- `android/session/model { sessionId, provider, model, reasoningEffort? } | { sessionId, model: null }` →
  `{ selected: { provider, model, reasoningEffort? } }` (plugin-guard `session-model.js`, through patch 10; #53). Each
  conversation's own model (the app's `sessions.modelProvider/modelId/modelEffort`: a copy of the default taken at its
  first message, changed by the composer's model chip; rows without one follow the default). **The app sends it before
  each `session/prompt`, after `android/session/mode`, and right away when the user switches the model of a running
  conversation.** `provider` / `model` / `reasoningEffort` follow `initialize`'s rules (DeepSeek: the key or account
  route and its Effort id; third-party: the level only while `android/models/reasoning` lists it). The engine validates
  it like `initialize` (dsh `llm.resolveCallConfig`: a registered route, an accepted level; else a JSON-RPC error, which
  fails the prompt) and records it on the conversation's root Agent with dsh's model selection (`agent.model.select`,
  what the Web host's `session/selectModel` does; a `model/selection` session event the app does not log): it routes
  the Agent's next model request (between steps, also inside a running turn), names the model in the system prompt,
  and dsh's `installModelSelection` adds its switch notice (`user/message` `source { kind: 'model-selection', form:
  'notice', summary: 'from → to' }`, the app shows a quiet line) to the first request after a provider/model change.
  Subagents take the route of their parent's latest request (dsh-subagent). Sent before the Agent exists, it is
  selected at `agent/created` (new or resumed). `model: null` goes back to the Agent's creation route (`initialize`'s).
  A resumed session starts on `initialize`'s route again (the SDK server selects it): the app re-sends its own.
  A conversation whose own model is no longer available (provider removed or disabled, model dropped) runs on the
  default, which then becomes its own; the composer says so before the next message.
- `android/session/mode { sessionId, mode: null | SessionMode }` → `{}` (plugin-mode, through patch 10; §2.5). **The app
  sends it right after `android/session/permission`, before each `session/prompt`** (also after a resume).
- handles server requests `approval/request` `{ sessionId, toolName, callId?, reason? }` (answer `allowed-once |
  rejected | cancelled`) and `user-question/ask` `{ requestId, sessionId, questions }` (`ask_user_question` tool, plan
  mode; `user-question.cancelled { requestId }` withdraws one); consumes `session.event` / `session.status`
  notifications. Both requests come from a conversation's root Agent only: dsh pins a subagent's approval policy to
  `never` (a call that needs approval is refused in the engine and the subagent reports it to its parent) and refuses
  its questions (js/test/sdk-requests.test.mjs).
- Approval friction (plugin-guard, before anything reaches the app): read-only shell commands (`ls`, `cat`, `grep`,
  `getprop`, `dumpsys`, `settings get`, `pm list`, … with no output redirect; hardline-parsed) run without asking in
  every mode; `write`/`edit` inside `HOME`/`TMPDIR` run without asking unless the mode is 仅可查看 or unknown; a
  `sensitive` device tool asks once per conversation (after one `allowed-once`, later calls of that tool in the same
  root session run directly; the `reason` says so). `dangerous` tools always ask.
- What reaches the app is answered by the conversation's mode (`SessionStore.approve`): `read-only` rejects,
  `danger-full-access` allows everything but `dangerous`, `workspace-write` shows a card (允许一次 / 本会话允许 / 拒绝).
  本会话允许 is app-side: later requests for that tool in the same root session are answered `allowed-once` without a
  card. `dangerous` tools always show a card.
- Unattended (`auto_…`) sessions: the model gets a runtime-context note (nobody is watching, only the rule's tools run,
  unlock-waiting tools listed from metadata, finish with a notification-sized result); `user-question/ask` is never sent
  for them — plugin-guard answers "nobody is available" itself. No engine-side auto-allow of writes there.

### 2.4 Account (DeepSeek login) — `@dsh-android/plugin-account`, patch 10

dsh-base already mounts the account provider (`deepseek-account` → `@deepseek-ai/dsh-deepseek-account`: system
browser OAuth + PKCE S256 against `https://platform.deepseek.com`, grant in `$DSH_HOME`'s credential store, `resolveToken`
for model / web-search requests to `api.deepseek.com`, profile / balance, 401 → session expired, sign-out with background
revocation) and the `deepseek-account` model route. dsh's account RPC is a Web (Typert) controller, so the plugin
re-exposes the same operations as SDK methods (patch 10 lets profile plugins add SDK methods through an
`sdkExtensions` service and emit SDK notifications through the `sdk-extensions/notify` event). Methods work before
`initialize`. `client` (optional) = dsh `AccountClientMetadata` `{ locale, timezoneOffsetSeconds, version? }`
(version defaults to the engine's dsh version).

| App → engine | Result |
|---|---|
| `account/state {}` | `AccountView { status: 'signed-out' \| 'credential-stored', links: { usageUrl, topUpUrl }, attempt: null \| { id, phase, authorizeUrl?, expiresAt?, errorCode? } }` |
| `account/details { client? }` | `{ profile: null \| {status:'ready', value:{id,name,contact,avatarUrl}} \| {status:'failed'}, balance: null \| {status:'ready', value: Wallet[], bonusWallets: Wallet[]} \| {status:'failed'} }`, `Wallet = { currency: 'CNY'\|'USD', balance: decimal string }` |
| `account/sign-in/start { client? }` | `AccountView` (new or joined attempt; `phase` initializing → waiting-browser with `authorizeUrl` → exchanging → committing → succeeded \| failed \| expired \| cancelled) |
| `account/sign-in/cancel { attemptId }` | `AccountView` |
| `account/sign-out { client? }` | `AccountView` (local grant removed; Platform logout retried in the background; API keys untouched) |
| `account/tasks/running {}` | `{ running: boolean }` (running work on the account route; sign-out would interrupt it) |

Engine → app notifications: `account.changed { view }` (every state change, initial snapshot first),
`account.session-expired {}`, `account.signed-out {}`, `account.model-sign-in-required {}` (an account-model request was
refused for lack of a usable login), `account.callback { result: 'ok' | 'failed' | 'cancelled' }` (the browser reached the
callback).

Browser round trip on Android: `account/sign-in/start` opens a loopback HTTP server on `127.0.0.1:<random port>` (the
provider's `webServer`), sends `redirect_uri = http://127.0.0.1:<port>/oauth/callback` to Platform's `auth_init` and
returns; the app shows `authorizeUrl` (+ `theme=light|dark`) in its own sign-in screen, a WebView inside MainActivity
(feature/account/PlatformWebScreen.kt; no Custom Tab, so OEM browsers cannot turn it into a separate browser task).
Platform redirects the page to the loopback callback (cleartext allowed for 127.0.0.1 / localhost only, via
`network_security_config`); the provider validates `state`, exchanges the code with the PKCE verifier and commits the
grant. Instead of Platform's completion page (or dsh's "close this tab" page), the callback answers with a local page that
opens `intent://account/login?result=…#Intent;scheme=dsh-android;package=<pkg>;end` (automatically, and from a 返回 DSH
button); the WebView intercepts that navigation and closes the screen, which also closes when the attempt settles.
Closing the screen (✕, or Back with no page history) cancels the attempt (`account/sign-in/cancel`).

Inside that WebView every http(s) navigation stays put — tapped links, scripted navigations, redirects and popups
(`window.open` / `target=_blank` get a child WebView over the page, same session, so `window.opener` works): the
provider steps (Google's `signin/oauth/v3/consent?as=…&xsrf=…`, AWS WAF) are bound to the WebView's cookies, and handing
one to another browser broke the flow (#13, #49: Google 400 malformed). Only non-web schemes leave (`intent:` for other
apps, `mailto:`, …; `feature/account/SignInRouting.kt`).

用浏览器登录 (#49): Google may refuse OAuth in an embedded WebView (RFC 8252; `Error 403: disallowed_useragent` on
`accounts.google.com/signin/oauth/error?authError=…`, or "This browser or app may not be secure" on `…/signin/rejected`).
The screen detects those (URL, Google page text, an HTTP error page from Google Accounts) and offers 用浏览器登录; a link
under the page offers it at any time. It cancels the attempt shown in the WebView, starts a new one and opens its
`authorizeUrl` in a Custom Tab (default browser's provider; plain `ACTION_VIEW` when there is none) launched from
MainActivity, so it sits on top of the app's task; later attempts in the same process go there directly. Nothing changes
on the engine side: the browser follows Platform's redirect to `http://127.0.0.1:<port>/oauth/callback` (loopback is
shared by every app on the device; the engine runs in a foreground service while the attempt is active), and the
completion page's `intent://account/login?…;scheme=dsh-android;package=<pkg>;end` (automatic, or the 返回 DSH button)
reaches MainActivity's VIEW filter `dsh-android://account` (singleTask, which clears the Custom Tab); that filter also
serves a sign-in link copied into another browser. The PKCE verifier and `state` stay in the engine's memory: if
Android kills the app process while the user is in the browser, the loopback is gone with them and the user signs in
again (the browser shows a connection error, the dialog no attempt).

**Session id convention:** attended sessions use a random UUID. Sessions started by automations use `auto_<ruleId>_<uuid>`; the app auto-answers `approval/request` for these (allowed only if the tool is in the rule's whitelist, else `rejected`).

### 2.5 Session modes — `@dsh-android/plugin-mode`

A conversation's mode (issue #3) limits its tools and adds prompt text. The app owns the definitions
(`core/model/SessionMode.kt`, Settings → 会话模式) and sends the resolved mode; the engine stores nothing.

```ts
interface SessionMode {          // `mode` of android/session/mode; null = unrestricted (forget)
  id: string                     // "default" | "phone" | "code" | "chat" | "u_…" (user modes)
  name: string                   // display name (model-facing heading)
  prompt?: string                // extra system-prompt text (≤ 8000 chars)
  deviceGroups?: string[]        // device ToolGroup ids offered; absent = every group
  tools?: string[]               // built-in categories offered; absent = all
                                 //   shell: bash, pwsh, terminal_*, job_*   files_read: read, read_image, glob, grep
                                 //   files_write: write, edit   web: web_search, web_fetch
                                 //   subagent: subagent, subagent_fork, list_subagent_models, send_message, interrupt_agent, list_agents,
                                 //     wait_agent, team_task_* (agent teams)
                                 //   extensions: tools of third-party plugins (js patch 19 ownership) and of MCP servers (mcp__*)
  skills?: boolean               // false hides the `skill` tool (and with it dsh's skill catalog); default true
}
```

Tools in no category (ask_user_question, todo_write, goals, working_directory, exit_plan_mode, …) are never hidden.
`extensions` must be listed for a restricted mode to keep plugin and MCP tools: the read-only built-in modes leave it
out (nothing says a plugin tool only reads); a user mode that lists every built-in category should get it on migration.
Unknown category ids are ignored; the default mode (`{ id: "default" }`, nothing restricted) changes nothing.

Per root session (subagents resolve to their root, like approvals), for every agent of the conversation —
on `agent/created` (new, resumed, cleared, compacted) and when the app sends the mode:
- `agent.ctx.tools.restrict({ deny })` with the excluded names that exist in the agent's view (dsh rejects unknown
  names), re-derived on `tools/change` (device tools re-register after a bridge reconnect);
- a global `ctx.tools.guard` refuses an excluded call outright ("not available in this conversation's mode");
- the prompt text, a `# Conversation mode: <name>` heading and (when tools are limited) a note that missing tools are
  unavailable here go into a per-agent section `android:mode` (order 150, not interpolated); the `system-prompt/assemble`
  waterfall drops `tool:<name>` guidance sections of excluded tools (bash and jobs render theirs unconditionally);
  plugin-guard's phone-context section describes only the device tools / shell the agent sees;
- the root session's log gets the plugin record `plugin:android-mode/selected { id, name }` when the mode differs from
  the last record (a log without one is the default mode). It is `ignorable` and never model-visible; the app does not
  store it (`UNLOGGED`), the session row already has `modeId`.

The app lets the user pick the mode only before the conversation's first message, so a mode never changes mid-history
(an edited user mode applies from the next prompt). CapabilityHub additionally refuses device calls of a group the
session's mode excludes (`not_authorized`). `capability/list` stays global.

#### 2.5.1 Deferred tools (issue #36)

Tool definitions are input on every request; with all device groups a bare "Hi" cost ~19k input tokens, ~90 % of
them schemas. plugin-mode (`deferred.js`) therefore loads definitions on demand, in every mode:

- **Always loaded** (when the mode offers them): bash, read, read_image, write, edit, glob, grep, web_search, web_fetch,
  skill, ask_user_question, todo_write, the goal tools, `load_tools`, and any built-in not listed below.
- **Deferred**: every device tool, every third-party plugin / MCP tool, and the built-in groups `jobs` (job_*),
  `subagents` (subagent, subagent_fork, list_subagent_models, send_message, interrupt_agent, list_agents, wait_agent,
  team_task_*) and `session`
  (exit_plan_mode; dsh 0.2.2 also had `working_directory`, removed in 0.3.0 — a deferred catalog group may be empty/absent). They are hidden with the same per-agent `tools.restrict({ deny })` as excluded
  tools and listed in a per-agent section `android:deferred-tools` (order 160; `# Tools loaded on demand`, one line per
  group: id, short summary, tool names; extension tools with a one-sentence hint). Fewer than 3 deferrable tools are
  simply loaded (no catalog, no loader).
- `load_tools { names: string[] }` takes tool and/or group names, adds them to the conversation's loaded set (per root
  session, shared by subagents) and re-applies the restriction; the next step's request offers them. Excluded or unknown
  names are reported back. No approval (it only changes what the model may call).
- **Caching**: loading only adds tools. The catalog lists every deferred tool whether loaded or not, the `tool:<name>`
  guidance sections of deferred built-ins are always dropped (the catalog line carries their gist), and plugin-guard's
  phone section counts deferred tools as available (`androidToolScope.deferred(name, agent)`), so the system prompt does
  not change on a load. dsh logs the addition (`developer/message` tool-addition); routes with mid-conversation tool
  changes (official DeepSeek, `toolUpdate: addition-only`) send the new definitions after the cached prefix
  (`defer_loading` + a `tool_addition` system block), other routes resend the tool list once per load.
- **Persistence**: the loaded set is the deferrable tools the session's logged request header already offers plus the
  plugin records `plugin:android-mode/tools-loaded { names }` (ignorable, never model-visible) the loader writes, so a
  resumed conversation (and one started before this change, whose header lists every tool) never loses a tool.
- Row config `deferTools: false` (android-mode) loads everything up front.

### 2.6 Extensions — `@dsh-android/plugin-extensions`

Plugins, skills and MCP servers: `android/ext/*` methods and `android.ext.*` notifications, specified in
[`PLUGINS-CONTRACT.md`](PLUGINS-CONTRACT.md) §3–§5.

### 2.7 Turn ends and continuation — `@dsh-android/plugin-guard` (`continuation.js`, #37)

dsh's loop has no step limit. A turn ends (`turn/end.reason.kind`) when the model answers without a tool call
(`completed`), on the output cap (`max-tokens`), when a pre-step hook refuses (`blocked`: a budget, an archived
session), on an error (`error`) or when the run is stopped (`aborted`; the app stops the engine). The phone profile
disables dsh's same-session goals (`tool-goal`, `goal-round-driver`, `command-goal`): a goal round is a new turn
started while the session is idle, which the app showed as the run ending; long tasks continue inside the turn.

- **Continuation.** At dsh's `agent/turn-stopping` of a root session, when the model's last answer has no tool call
  and the turn's own todo list (`todo/write` since its `turn/start`) has `pending`/`in_progress` items — or the answer
  claims the work goes on by itself ("下一轮会自动继续") — and it does not ask the user anything, plugin-guard injects
  a next-step `user/message` with `source { kind: "android-continue", form: "notice", summary }` (model-facing:
  continue now, do not repeat what succeeded, or stop and say why). The turn and the session status stay running.
  No second nudge when the model answered the previous one without calling a tool; at most 8 per turn.
- **Outcome record.** Before `turn/end`, an ignorable `plugin:android-guard/turn-outcome { turn, reason, todos:
  { pending, inProgress, completed } | null, nudges }` with `reason` `done` | `needs_user` | `pending_work` (stopped
  with work left despite a nudge) | `continue_limit`; a budget refusal records `{ turn, reason: "budget", kind, used,
  limit }` (then `turn/end` `blocked`).
- **App.** `Turn.endReason` (Projection.kt) maps both: `done`/`needs_user` read as a normal reply; `pending_work`,
  `continue_limit`, `budget` and `max-tokens` get an end card (reason, todo progress, next item, 继续). Without a
  record (older engine) a `completed` turn whose todo list has open items counts as `pending_work`. 继续 logs an
  `app/notice { kind: "user_continue" }` and sends an app prompt (`[DSH] …`, do not repeat what succeeded); the
  continuation turn folds into the ended one. The nudge shows as a notice inside the turn.

### 2.8 Plugin "/" commands — `session/query` (patch 25) and `android/ext/commands` (#100)

A third-party plugin registers human commands in dsh's command registry (`ctx.commands.register({ name, description,
input?: { hint }, handler })`, e.g. dsh-rewind's `/rewind`). dsh's own composers run a typed `/name …` line through
the registry instead of sending it to the model; the phone does the same.

- **Listing.** `android/ext/commands` → `{ commands: [{ name, description, hint?, plugin }] }` (plugin-extensions): the
  global registrations whose Loader row belongs to a third-party bundle (js patch 19 `commands.ownerOf`), so dsh's own
  commands (`compact`, `plan`, `goal`, `permission`, `feedback`, `export`) are never listed. The same list is pushed as
  `android.ext.commands { commands }` after every boot and whenever the registry changes (debounced 200 ms). The app
  keeps the last one (`ExtensionsStore.commands`) and asks again when the composer's "/" list opens on a running engine.
  The list shows them after the app's own commands as `/name` with description, input hint and plugin; picking one
  writes `/name ` (with a space when it takes input) into the draft.
- **Running.** A sent draft whose first word is `/name` of a listed command (dsh's `parseCommand`: lowercase
  `[a-z][a-z0-9_-]*`, then the end or whitespace; a name the last list lacks is checked with the engine first, starting
  it if needed) goes to `session/query { sessionId, contentBlocks }` at once — not queued behind a running turn, never
  steered — after the conversation's preset, mode, model and pending working directory, as for a prompt. Stock dsh's
  `session/query` routes only `compact` / `permission` / `plan` / `goal`; **patch 25** routes any definition that is not
  first-party as typed (`/name` + its raw input). The answer is `{ kind: 'command', execution: { commandId, result:
  { kind: 'success' | 'error', text? } } }`; a handler that throws is a JSON-RPC error (dsh still logs its
  `command/done` error). Everything else — an unknown `/word`, a path like `/sdcard/a.txt`, any other text — stays a
  `session/prompt`. A computer's dsh (§5) has no `android/ext`: nothing is routed there.
- **Log.** dsh appends log-only `command/run { commandId, name, args?, source }` and `command/done { commandId, kind,
  text?, sourceEventSeq? }` (no turn; the model never sees them) and notifies `session.query.completed { sessionId,
  commandId, finishReason, finalResponse }` (ignored by the app). The conversation shows each command as its own entry
  — the line as typed, then 正在执行 / 已执行 / 执行失败 and the plugin's text verbatim — after the turn it was sent
  during. A failure before the engine ran it (engine start, no model) is an app record `app/command { line, error }`
  shown the same way.
- **What a command changes** arrives as ordinary events. A rewind (dsh-rewind-plugin, dsh-purge-community, …)
  appends an **empty** `user/message` or `assistant/message` whose `surfaceOp` is `{ op: 'replace', startSeq, endSeq }`:
  the model no longer sees that range, and the conversation hides it (`Surface.removed`): the events from `startSeq`
  (plus the `turn/start` / inbox entry that opened its turn) up to the marker, except later commands (the rewind's own
  `command/run`). A replacement with content (a compaction summary, a pruned tool result) hides nothing. The app keeps
  `startSeq` / `endSeq` in log seqs (shifted by the generation's `LogSeqs` offset). Usage of hidden replies still
  counts. dsh-rewind 0.11.x (`{ op, start, end }`, `session.events`) predates dsh 0.2.2 and fails there with its own error.

## 3. Capability channel (`DSH_BRIDGE_FD`)

A `socketpair(AF_UNIX, SOCK_STREAM)`; Node opens it with `new net.Socket({ fd })`. Newline-delimited JSON-RPC 2.0, both directions.

### Node → App requests
- `capability/list {}` → `{ tools: ToolDescriptor[] }`
- `capability/invoke { sessionId, callId, tool, args, timeoutMs? }` → `ToolResult` (`timeoutMs`: the budget the plugin uses for this call, see §3.1)
- `experience/turn { sessionId, ok }` → `{ reflect: boolean, package?, label? }` — a root turn that used app/screen
  tools ended (`ok`: `turn/end` reason `completed`). The app records the turn's tap route (App 经验库) and says whether
  the plugin should reflect on it (successful, in an app, setting 任务结束后自动总结经验 on).

```ts
interface ToolDescriptor {
  name: string            // e.g. "file_search"
  group: string           // files | apps | screen | system | notifications | comms | media | clipboard | browser | rules
  description: string     // model-facing, English
  inputSchema: object     // JSON Schema
  risk: "read" | "write" | "sensitive" | "dangerous"
  needsUnlock: boolean
  timeoutMs: number       // the tool's time budget (§3.1); default 300000, 900000 for needsUnlock tools
}
interface ToolResult {
  ok: boolean
  content: Array<{ type: "text", text: string } | { type: "image", mimeType: string, data: string /* base64 */ }>
  error?: { code: "not_authorized" | "permission_missing" | "device_locked_timeout" | "waiting_for_user" | "timeout" | "cancelled"
                 | "invalid_args" | "shizuku_unavailable" | "needs_user" | "failed"
                 | "termux_unavailable" | "termux_not_allowed" | "termux_no_reply" | "termux_failed" | string, message: string }
}
```

Descriptions are static: they never carry live state (Shizuku up/down, permissions), because every description
change re-lists the tools and re-bills the cached prompt. Availability is reported in the call's result (`path=…`,
"via Shizuku" / "via ADB": shell-user commands run through Shizuku when ready, else the app's own wireless-debugging
ADB channel, #71) or error (`shizuku_unavailable` = neither shell channel is usable, `permission_missing`). `capability/changed` is only sent when the
user changes which tool groups are enabled.

The app is authoritative for: which groups are enabled, runtime permissions, lock-state waiting (a `needsUnlock` call while locked is held by the app, which posts a "continue after unlock" notification; the request resolves after unlock, or with `waiting_for_user` when the budget runs out), and unattended whitelists.

### 3.1 Timeouts and cancellation

A call that the engine has given up on must never act later (e.g. tap stale coordinates after an unlock two hours
later, or send an SMS twice after a retry). The rules:

1. **One budget per tool.** `ToolDescriptor.timeoutMs` (set in the app's `Tool` definition) is the single source of
   truth. The plugin registers the dsh tool with `timeoutMs + 15 s`, sends `timeoutMs` in `capability/invoke`, and
   times the bridge request out at `timeoutMs + 10 s`.
2. **The app answers first.** CapabilityHub runs the call with a deadline of `timeoutMs − 5 s`. Every wait for the
   user inside it — unlock, the permission card, the Shizuku card, the takeover card — is a cancellable suspension
   bounded by that deadline. When the deadline passes the call is cancelled and answered with
   `waiting_for_user` ("still waiting for the user to …; nothing was done; call again") or `timeout` (the tool's own
   work overran). The model can simply call the tool again when the user is ready.
3. **Acting re-checks.** After any wait, the hub checks that the call is still live right before invoking the tool
   (`EngineCalls.ensureCallActive()`), so a call cancelled while it waited never starts its side effect.
4. **Cancel from the engine.** When the plugin's bridge request times out, or the turn is aborted (`exec.signal`,
   which dsh also aborts at the tool deadline), the plugin sends the notification
   `capability/cancel { sessionId, callId, reason: "timeout" | "aborted" }`. The app cancels that call's job (each
   bridge call runs in its own job, keyed by `sessionId` + `callId`); every wait inside unwinds, cards and the
   "unlock to continue" notification are removed in `finally`. The app may still answer the original request with
   `cancelled`; the plugin has already moved on and ignores it. Cancelling an unknown or finished call is a no-op.
   (`capability/cancel` is also accepted as a request, answered with `{ ok: true }`.)
5. **Engine loss.** On stop, crash, restart or bridge EOF, EngineManager tears the generation down: every in-flight
   engine request is cancelled (`EngineCallCancelled`, see `core/engine/EngineCalls.kt`) and
   `CapabilityHub.detach()` cancels all bridge calls. `CapabilityHub.cancelSession(id)` cancels one session's calls.
6. **Rule steps** (fixed tool calls run by an automation, no engine) use the descriptor budget too, except that a
   `needsUnlock` step may wait up to 2 h for the user to unlock; they are cancellable the same way.

### Node → App notifications
- `capability/cancel { sessionId, callId, reason? }` — the plugin gave up on this call (§3.1); the app cancels it.
- `budget/exceeded { sessionId, kind, used, limit }` — a budget refused a step; the app shows it in the conversation.
- `experience/notes { sessionId, package, notes: [{ kind: "entry"|"trap"|"fact", text }] }` — the post-turn
  reflection's findings (≤3); the app stores them like `app_note` add (dedupe, personal-data filter).

### App → Node notifications
- `capability/changed {}` — tool set changed (tool groups toggled); the plugin re-lists.
- `budget/update { sessionTokenLimit?: number, dailyTokenLimit?: number, dailyCostLimitCny?: number }`, sent after each
  engine start (the app currently sets only the two token limits; a limit of 0 is omitted). Token limits
  are metered **input-equivalent**: uncached input + cache writes + output, plus cache reads weighted by their price
  ratio (cacheRead / input = 0.1 by default). The cached prompt prefix (~13k tokens with all device groups) is re-read on
  every step; counting it at full weight made a 10-step task look like ~130k tokens (before deferred tools, §2.5.1; ~5k now plus what a conversation loads). The cost limit uses real prices.

## 4. dsh-side responsibilities (js/)
- `@dsh-android/plugin-device`: registers every `ToolDescriptor` as a dsh tool; maps `risk` → dsh approval requirement (`read` auto; others ask); per-tool timeouts from `ToolDescriptor.timeoutMs` and `capability/cancel` on timeout/abort (§3.1).
- `@dsh-android/plugin-account`: loopback OAuth callback server + account SDK methods/notifications (§2.4).
- `@dsh-android/plugin-mode`: session modes (§2.5): per-conversation tool restriction + guard, skills switch, mode prompt
  section, selection record; deferred tools and `load_tools` (§2.5.1).
- `@dsh-android/plugin-guard`: hardline command floor for the shell tool (relative paths resolve against the session
  cwd and any `cd` earlier in the command) and for the device tools that run a command line elsewhere: `adb_shell`
  (judged from `/`) and `termux_run` (#68; judged from its `cwd`, default and `~` = Termux's home); approval policy (§2); token/cost budget enforcement from `budget/update`;
  system-prompt section describing the phone context and the tool-priority rule (system API > intent/deeplink >
  Shizuku > accessibility clicks), whose "works while locked" examples are derived from `needsUnlock:false`
  descriptors; unattended-run context; post-turn reflection for the App 经验库 (`experience.js`: one tool-free call
  with the session's model over a ≤3k-char step trace, metered into the budget ledger); dsh `ctx.logger` warnings/errors mirrored to stderr (`[dsh:<name>] warn: …` in
  engine.log); third-party models' reasoning levels for the composer (`android/models/reasoning`, §2).
- dsh **0.2.2-rc.5** (pinned exactly in `js/engine/package.json`). The profile keeps dsh-sdk-app's `dsh-time-context` and
  `dsh-tool-ask-user`, and disables `otel` and `llm-pi-ai` (cold start:
  ~1000 → ~500 modules at boot; build-engine prunes the provider SDKs only pi-ai reaches). Third-party models go
  through `llm-service-lite` instead (`@snnh/dsh-llm-service-lite` 0.2.1, MIT, vendored as built in
  `js/packages/llm-service-lite/`: one ~220 KB module + `eventsource-parser`, no vendor SDK), mounted dormant: no
  route until the user patch layer (§1.1) supplies providers.
- Profile `android`: dsh-base + dsh-sdk-app minus HMR, Office, schedules, the plugin manager's agent tools, desktop-host
  rows (browser connection, uploads, workspaces, file references, `present`) and experimental bundles; shell →
  `/system/bin/sh`; DeepSeek web search on, through DeepSeek Messages search on every route (`web.searchProvider:
  deepseek-official`; dsh 0.2.2's default for non-DeepSeek routes is the per-search-billed DeepSeek Search API).
- `patches/`: platform `android` support (flock loader → `DSH_NATIVE_DIR`, require-builtin → `--expose-internals`), `bash -c` → `/system/bin/sh -c`, attachment hard-link → copy fallback, ripgrep path → `PATH`, sharp wasm, SDK extension methods, SDK prompt steer, SDK query routing of plugin commands, tool/command owners, plugin-market fetch hook; sandbox chain: none on android (approval-only). node-pty is not patched (no terminal row is mounted; `libdsh_pty.so` is unused).

## 5. Remote mode: a computer's dsh over SSH (#51)

The app can drive the stock dsh (≥ 0.2.2) installed on a computer instead of the embedded engine. It is the same
SDK channel (§2) with the same client (`JsonRpcPeer`) over a different byte stream: the stdin/stdout of one SSH exec
channel running `dsh --profile sdk` (dsh-base + dsh-sdk-app; stdout belongs to JSON-RPC, the process exits when its
stdin ends). Code: `core/remote/`; `core/engine/SdkEngine` is the interface both runtimes implement.

**Connection** (`SshConnection`, Apache MINA SSHD 2.20): host / port / user from the host entry, password or private
key (OpenSSH / PEM; Ed25519 through `net.i2p.crypto:eddsa`, ECDSA, RSA) + passphrase from `SecretStore`. Host keys are
trust-on-first-use: the entry stores the trusted key as an OpenSSH public key line and its SHA-256 fingerprint
(`SHA256:…`, as `ssh-keygen -lf` prints it); an unknown or different key aborts the handshake before authentication
(`HostKeyUnknown` / `HostKeyChanged`, carrying the presented key) and only 设置 → 远程主机 → 测试连接 can trust one (a
change behind a loud warning with a confirmation checkbox). Keepalive: `keepalive@openssh.com` every 15 s, 3 missed
replies close the session. Key exchanges: MINA's defaults minus any Montgomery-curve method (curve25519 / curve448 and
the sntrup / ML-KEM hybrids on X25519) whose real key agreement fails on the device (`SshAlgorithms`: on Android the
XDH key pair and agreement can come from different providers, and API < 33 has no XDH); ECDH nistp* and DH group
exchange always remain. No `~/.ssh` files are read on the phone.

**Launch** (`RemoteLaunch`): the exec command is a fixed `sh -c '<script>'` with no value in it and no quoting that
bash / zsh / fish / sh would read differently. The app writes the values to the channel's stdin first, as
`NAME=value` lines ended by an empty line: `DSH_REMOTE_ID` (host entry id), `DSH_REMOTE_WORKDIR`, `DSH_REMOTE_CMD`,
then `DEEPSEEK_API_KEY` (this phone's key, when the entry shares it) and the user's variables. Secrets therefore never
appear in the remote process list or on its disk. The script:

1. exports those lines; enters the working directory (`~` / `~/…` expanded; empty = `$HOME`), else prints
   `DSH-REMOTE-ERR workdir <dir>` and exits 3;
2. resolves the command (an existing file path is used as is, otherwise the text is split into words, e.g.
   `npx -y @deepseek-ai/dsh`); a command with a `/` puts its directory first in `PATH` (the Node next to an nvm dsh);
   a command not on the non-interactive `PATH` is looked up again with the login shell's `PATH`
   (`$SHELL -lc 'echo "DSHPATH=$PATH"'`, stdin from `/dev/null`); still missing: `DSH-REMOTE-ERR nodsh <cmd>`, exit 127;
3. takeover: `~/.cache/dsh-android/<DSH_REMOTE_ID>.pid` names the dsh a previous connection of this host entry
   started; if that process is alive and its arguments contain `--profile sdk` (a link that died without the server
   noticing) it gets SIGTERM, up to 5 s, then SIGKILL, so the new process can open the same sessions. The script's
   own pid (dsh's after `exec`) is written there;
4. prints `DSH-REMOTE-OK <cwd>` and `exec <command> --profile sdk`.

The app reads stdout byte by byte up to the `DSH-REMOTE-` line (a login banner before it is skipped; 60 s limit),
then hands the stream to `JsonRpcPeer`. stderr is kept (last 4000 characters) for failure details: a dsh that exits
while booting (old Node, broken install) is `DshExited` with that tail.

**Protocol differences** (stock dsh, `RemoteRuntime`): `initialize { cwd: <the script's cwd>, provider, model,
approvalRequests: true, capabilities: { userQuestions: true } }` with the host entry's route (default
`deepseek-official` / the app's default DeepSeek model; a provider configured on the computer can be named). None of
the Android extensions exist there (`android/session/*`, `android/models/reasoning`, `account/*`, `android/ext/*`,
the capability bridge, `session/prompt` `mode: 'steer'`), so the app never sends them to a remote runtime: the
permission mode is applied only app-side (`SessionStore.approve` answers `approval/request` by the conversation's
preset), a message sent while a remote turn runs waits in the app queue, there is no model / mode picker, no device
tools, no file attachments (images are sent inline), and phone-network waiting (§2 `waitForNetwork`) does not apply.
编辑 / 重试 / 分叉 (#2) need `android/session/fork`, so remote conversations offer none (SessionStore refuses as a
backstop). 工作目录 (#76) picks a folder of this phone, so it is hidden there (the host entry's directory applies;
`session/working-directory/set` itself is stock). Reasoning translation (#15) is text-only and keeps using the
embedded engine (`android/reasoning/translate`), also for remote conversations.
`approval/request`, `user-question/ask`, `session.event`, `session.status`, `subagent.started`, `session/resume` and
`shutdown` are used exactly as with the embedded engine.

**Lifecycle** (`RemoteEngine`, one per host entry): connects at a conversation's first prompt; a foreground service
(`RemoteService`, specialUse) keeps the app process alive while any host is connected; disconnects after 10 minutes
without a run of that host. Losing the link (keepalive, server gone, or the phone's default network changing, which
reconnects at once) is an engine loss for that host's conversations only: SessionStore resumes them on a new
connection (`session/resume`, after the takeover above) and continues each interrupted one once with a
disconnect-specific continuation prompt; repeated losses fall under the same `RestartPolicy` backoff / breaker as
`:engine` crashes, except that a network switch retries after 1 s without counting. Stop in a remote conversation
ends that host's dsh (`shutdown`), not the embedded engine. Failures are classified (`RemoteException.Kind`: Offline,
Dns, Timeout, Refused, Unreachable, HostKeyUnknown, HostKeyChanged, Auth, KeyInvalid, KeyPassphrase, Workdir, NoDsh,
DshExited, Initialize, Disconnected, HostMissing) and logged as `app/error { kind: "remote", code: <Kind> }`.

**Storage**: host entries in the DataStore `remote_hosts` (JSON: name, address, port, user, auth kind, workdir,
command, provider, model, share-key switch, trusted host key) plus the active workspace; password, private key,
passphrase and the environment text in `SecretStore` (`remote-<id>-password|key|passphrase|env`). Each conversation
row records its runtime in `sessions.hostId` (null = this phone; Room v7). Deleting a host entry deletes its secrets
and its conversations on the phone; dsh's own session logs on the computer stay.
