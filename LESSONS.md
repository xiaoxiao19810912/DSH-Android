<!-- reviewed-through: cec8490 (2026-12-13 11:24 +0800) -->
# Lessons from Merged Work

记录返工、漏修兄弟端、集成回退、契约漂移、薄弱验证或踩坑根治暴露的**共性缺陷模式**。改代码与提交前双层自查必对照本文，日常根治同类隐患时同次按契约沉淀（**勿改首行 `reviewed-through` 游标**，仅 lessons 批量复盘推进）；静态架构与协议事实记 `docs/`、`js/README.md`、`native/README.md`，不入本文。

- **条目契约**：`**可证伪规则**` → 根因与具体证据（提交 SHA 或同次修复涉及的文件/符号） → `Seen N× (YYYY-MM-DD, ...)`（按独立自然日计数；命中已有规则则补证据并加日期）。
- **3× 晋升闭环（防膨胀）**：满 **3 个自然日**（或写下后再次重犯）在同次提交晋升——**只允许**把防真实崩溃、数据损坏、打包遗漏或跨端契约断裂的规则下沉进快速确定性守卫（`app/src/test/`、`js/test/`、`js/build-engine.sh` verify）；无法静态/单测拦截的提炼进 `AGENTS.md`，随后收缩进文末 `## 已晋升` 单行归档；活跃区保持 ≤ 200 行。

## App ↔ Engine 契约与上游补丁

**跨 Kotlin ↔ JS 新增或修改 SDK/桥接方法时，必在同次提交补齐能力元数据透传、契约文档对应章节（校验无悬空引用）与真实引擎端到端测试。**
- `#97` 接入 `android/models/list` 初版（`30ce806`）漏透传 `inputModalities` 且未写入 `docs/ENGINE-CONTRACT.md`（代码引用了不存在的 `§A2`），随后在 `cafbb61` 补齐能力透传、契约 §2 与 `js/test/session-model-engine.test.mjs` 真实引擎测试。
- Seen 1× (2026-12-01).

**升级上游 `dsh` 或改动 `js/patches/` 后，必跑通 `js/build-engine.sh`（零 fuzz 检验）及全部受影响的 `DSH_STAGE_NM` 引擎测试，不可仅凭局部单测放行。**
- 升级 `dsh 0.2.2-rc.5`（`37d8b7b`）后接连补修代理直连回退（`c420bcd`）、`dsh-fs-local` 硬链复制回退与补丁零 fuzz 对齐（`6af53d3`）、过滤 `0.2.2` 新增的 web-search 请求记录（`e490359`），以及禁止对应用外部目录 `fsync`（`ec7571c`，`#99`）。
- Seen 3× (2026-11-24, 2026-12-13, 2026-12-15). 2026-12-15 升 `dsh 0.3.0-rc.2` 时因 `llm-service-lite` 依赖范围与 `@snnh/llm-api` 线级回归先红后绿；`upgrade-manifest`/`gateway-replay`/`package-files` 与 `build-engine` verify 已把该类问题纳入守卫。

**升级 dsh 小版本不能只对照导出符号：`tools.schemas()`→`getAll()`、`webServer.register`→`webserver/request` waterfall、`working-directory/change`→`workspace-root/change`、`working_directory` 工具被删，都是 0.3 实测断层；每项都要有 0.3 stage 端到端测试或宿主 e2e，不能只靠模块级 fake。**
- `0.3.0-rc.2` 升级（`3a05117`）：`plugin-extensions` 工具/MCP 列表因 `schemas()` 被删而为空；`plugin-account` loopback 因 `webServer` 改为 `webserver/request` waterfall 导致回调 404；App `Projection`/`SessionStore` 因事件改名丢失工作目录。分别由 `extensions.test.mjs`、`host-e2e` C/D、`ProjectorTest`/`working-directory-engine.test.mjs` 回归锁定；`host-e2e` F 的 deferred 示例改用仍存在的 `job_list`。
- 07 profile 模板退役后，任何**直接 spawn `dsh --profile android`** 的宿主脚本/工具必须先调用 `ensureCustomProfile`（App 入口 `main.mjs` 会自动做）：`host-ac8-resume.mjs` 因绕过入口在 0.3 报 `profile "android" does not exist`，补 bootstrap 后真实 key AC8 通过；phase E 原来假设 `android-env` 必打时区日志，在已是 Asia/Shanghai 的宿主会误报，现固定以 `TZ=UTC` 启动模拟 Android 环境。
- Seen 1× (2026-12-15, dsh 0.3.0-rc.2 升级).

**协议线迁入新依赖（`@snnh/llm-api`）后，旧 adapter 补丁不能按旧行号机械迁移：必须对真实 fixture 逐项核对线级行为；未上游化部分用单个 vendored 补丁显式登记（manifest + UPSTREAM），并以 `gateway-replay` 全量作门槛。**
- 0.5.1 将 chat wire 移入 `@snnh/llm-api 0.4.1` 后，`gateway-replay` 从 99 跌到 84；patch 26 + adapter 回显元数据恢复 99/99（`3a05117`，见 `资料/10`、`证据/engine-tests-final-summary.txt`）。
- Seen 1× (2026-12-15, dsh 0.3.0-rc.2 升级).

**第三方模型网关兼容改动必按厂商/协议精确限定作用域并以真实响应字节 fixture（`js/test/fixtures/gateways/`）锁定，解析异常绝不可伪装为可重试的 `TRANSPORT` 网络错误。**
- 网关每帧返回 `"usage": null` 曾被 `classifyTransport` 误归为 `TRANSPORT` 重试 ~25s 报断网（patch 16）；OpenAI Responses 推理模型续轮缺 `encrypted_content` 报错（`9df3914`，patch 23）。所有非 Android 专属适配补丁须同步登记 `js/patches/UPSTREAM.md`。
- Seen 1× (2026-11-23).

## Android UI、交互与运行时

**浮层/状态栏窗口必须在主线程创建、`addView` 与 `removeViewImmediate`；工具协程里挂窗要 `withContext(Dispatchers.Main.immediate)`，后台线程移除要投递回主线程。**
- DSH 虚拟屏状态栏首版从工具协程直接 `addView`，被 `runCatching` 静默吞掉，真机完全不见状态栏；修复见 `08f02bb`（`AgentScreen.attachStatusBar`、`StatusBarWindows.StatusBarWindow.remove`）。Mika 源码 `RunPhoneStage.kt` 已注明“View 必须在主线程创建（否则 Can't create handler）”；`resolveStatusBar` 的 `ApplicationSharedMemory` 失败也说明窗口只能在 App 进程挂。
- Seen 1× (2026-12-14, 真机 `screencap` 验收).

**无障碍启用判定必须按 `ComponentName` 的包名+类名匹配；不要用 `flattenToString()` 做字符串包含。**
- Android 设置把 `enabled_accessibility_services` 存成短组件名（`pkg/.service...`），`ComponentName.flattenToString()` 可能返回全类名，导致服务真实已启用时设置页仍判“未授权”、悬浮球开关打不开；修复见 `08f02bb`（`PermissionCatalog.a11yEnabled`）与 `PermissionCatalogTest`。
- Seen 1× (2026-12-14, 真机开启无障碍后复验).

**“迁移 Mika UI”必须逐项对照 Mika 源码的交互与视觉（球/胶囊、扇形子按钮、手指控件、状态栏），功能存在不等于 UI 对齐；必须在真机截图上验收，不能只验证逻辑。**
- 首轮自称迁完“胶囊卡片”，用户真机验收指出四个缺口：悬浮球无 Mika 扇形子按钮、看不到手指形控制、点按不变蓝、虚拟屏状态栏不显示。`937edac` 才补上 `CapsuleBallView`、`FloatingBallArc`、AgentPip 手指开关与状态栏主线程修复；`FloatingBallCard` 也还没有完整覆盖 Mika 自由文本/权限内联等形态。
- Seen 1× (2026-12-14, 用户真机反馈).

**从悬浮/无障碍浮层启动 Activity 时，PendingIntent 的 background-start 特权在 HyperOS 上仍可能被拒；先走 Shizuku/ADB shell 的 `am start`，无 shell 再退回 PendingIntent，并用真机点击+日志验证。**
- 用户反馈扇形图标“点击没反应”；`logcat` 显示 `ActivityTaskManager: Abort background activity starts from 10486`，即使 `ActivityStarts` 已使用 `PendingIntent` + `MODE_BACKGROUND_ACTIVITY_START_ALLOWED` 且 `BAL_ALLOW_SAW_PERMISSION`。`4058982` 注入 `DeviceShell`，先 `am start`（uid 2000），无 shell 才退回 `ActivityStarts`；之后问这一屏/说话/打字/新对话/隐藏均在真机验证。
- Seen 1× (2026-12-14, Xiaomi Android 17 真机).

**虚拟屏状态栏不能只靠应用 overlay 自绘：HyperOS 会把 `TYPE_APPLICATION_OVERLAY` 限到 0.8 alpha，虚拟屏也没有 SystemUI insets；用无障碍 `TYPE_ACCESSIBILITY_OVERLAY` 镜像主屏真实状态栏图标并按虚拟 App 亮度着色，同时把无 insets（App 顶部按钮靠近/重叠）作为已知限制，不要宣称“与真屏完全一致”。**
- 旧自绘条只有时间+电量、深底白字，用户反馈颜色不一致；`dsh-status-bar` 的 `mAttrs alpha=0.8` / `mShownAlpha=0.8` 是发灰根因。`5b377f4` 改为 `rawScreenshot`→中位亮度 mask→`topLuma` 深浅 tint；`Settings` 首页截图与真屏时间/5G/Wi-Fi/电池一致；Mi 账号页无 insets 的返回/扫描按钮仍会靠近状态栏。详见 `docs/MIKA-CONTROL-MIGRATION.md` 与 `验收截图-2026-12-15/`。
- Seen 1× (2026-12-15, 真机 23:08–23:11 + 仿真机 PiP).

**虚拟屏空闲释放/交还不能在用户看着 DSH/PiP 时发生：`fromUser`（问这一屏搬入）任务会被 `release` 搬回主屏并置前、强制横屏；必须 DSH 前台跳过并刷新计时，且后台也不要对 `fromUser` 屏幕做 idle 释放（否则会盖在用户当前 App 上）。`633e4a4` 用 `ownsUserTask` 直接保留这类屏幕到显式交还；代价是长期占一块虚拟屏。**
- 2026-12-15 斗地主：05:50:05 停任务，06:00:05.5 7f15 空闲释放先 `moveRootTaskToDisplay(15430,0)`→`moveTaskToFront` 再 release display 19，游戏全屏横屏弹出；42c 的 display 18 因无 `fromUser` 同时释放不弹。`99caaa3` 加 `idleReleaseDue(... appForeground)` 并在前台刷新 `lastUsed`；`633e4a4` 再加 `ownsUserTask`，后台也不自动交还 `fromUser` 屏幕（单测 + `IdleHold` 包启动；真机 10 分钟未复跑）。
- Seen 1× (2026-12-15, 真机 06:00 + 单测).

**主界面/小窗的一次性语音、焦点请求必须带目标会话（或等价请求 ID）并在同一顺序 effect 里先新建/打开会话再触发；不能只靠 `handled` 按 session 重置，否则旧请求会让新会话自动听写、旧新 Composer 双启动报“语音识别正忙”。**
- 2026-12-15：问这一屏传 `EXTRA_COMPOSER=type` 却在 05:46:58.99 自动启动语音；Talk 首次“语音识别正忙”后手动点麦克风正常，均为 `_listenRequest` 跨会话保留 + 新 Composer `handled=0`。`99caaa3` 改 `requestListen(targetSessionId)`、`ComposerSlot` 只消费匹配会话，并合并 MainActivity pendingSession/New/Composer；真机语音复验待做。
- Seen 1× (2026-12-15, 真机日志 + 代码).

**同一 App/任务被多个会话操作、或 `app_launch(screen=main)` 遇到已在虚拟屏的任务时，工具结果必须与真实显示一致并有任务所有权/仲裁；不要让模型靠 `adb_shell am start --display` 绕行，也不要把“虚拟屏仍在”报成“已在用户屏打开”。**
- 斗地主 42c+7f15 重叠约 50s，task 15430 被迁 0→19→18→19→0；`app_launch(screen=main)` 实际仍在 display 18 却返回“Launched on user's screen… not in front”，模型遂 `am start --display 0` 造成首次全屏。`bdae032` 已修工具语义：`agentTaskOn` 命中虚拟屏即返回 `app_on_agent_screen`（当前/其他会话）、主屏 confirm 改看 display 0、提示词禁止 adb_shell 搬任务并加入限时 App 护栏；仿真机验证 `screen:main` 被拒后 App 留在虚拟屏/PiP。`0073a77` 再加跨会话所有权：`AgentScreen.agentTaskOwner` 识别别的会话虚拟屏上的同包 App，`app_launch`/`take_user_app` 返回 `app_on_other_agent_screen`，且在创建新屏前拒绝（仿真机会话 A Settings → 会话 B 被拒、display 数不变）。**仍缺**：语音/打字/新对话入口在旧会话运行时仍可新建、完整租约/接管确认。`b148c7a` 已给 Ask 加并发保护：`openAskScreen` 在新建/搬 App 前查 `AgentStatus.activeAskConflict`（Approval > Question > Running，子代理计 root），有活跃会话就 Toast + 拉回该会话，不新建/不移动；`AskConflictTest` 5 条。`b6ae1db` 在 `plugin-guard/hardline.js` 加 `display-move` 硬拦截（`am start --display`/`am display move-*`/`am task move|focus|resize`；普通 `am start` 仍放行；`hardline.test.mjs` 正反例）；该拦截需重建 `engine.zip` 才进 APK；已用 mock `adb_shell am start --display 0` 在 app 内端到端验证 `HARDLINE_BLOCKED (rule: display-move)`（`验收截图-2026-12-15-Hardline仿真机/`）。
- Seen 1× (2026-12-15, `分析-斗地主任务-2026-12-15/分析报告.md` + `验收截图-2026-12-15-LaunchGuard仿真机/`).

**限时游戏/视觉任务的截图必须有预算/去重/裁剪与倒计时提示；长思考或反复 `screen_capture` 会让出牌超时进入托管，不能用“最后赢了”掩盖模型没出牌。**
- 7f15 2.87min 内 14 张 `screen_capture`（另有 30 次 OCR 内部截图）；05:48:18 后思考+找工具约 40s，超过约 21s 倒计时 → 托管；模型 0 张牌由自己打出，靠托管赢了 1 局；第二局未开。报告 §4/§6.4 给出裁剪/帧 hash 去重/图片预算/倒计时 OCR/游戏 guide 方案。`bdae032` 已在 screenSection 加“限时 App：每回合至多一张 capture、倒计时中不跑图像分析脚本、遇托管及时取消/告知”护栏；`3dfbf9c` 再加工具层 `ScreenCaptureBudget`：每回合最多 3 张图片、同回合字节相同的图片不重发（不占预算）、新回合重置；`ScreenCaptureBudgetTest` 5 条。`67196c4` 加 `screen_capture(x,y,width,height)` 裁剪，caption 必须给 `tap = crop origin + image*scale`（裁剪后若仍按整屏乘系数，点击会全错）；`ScreenCaptureCropTest` 5 条 + 仿真机 `crop capture` 验证 `imageY*1.000 + 400`。**工具层自动裁剪/结构化牌面/倒计时 OCR 仍未做**。
- Seen 1× (2026-12-15, `分析-斗地主任务-2026-12-15/分析报告.md`).

**用 Android 仿真机测 DSH 时优先选带 SystemUI/Settings 的 AOSP 手机镜像（非 ATD），Shizuku 用 adb 模式 + 应用内 Allow；mock LLM 可覆盖工具链/虚拟屏/PiP，但 HyperOS 限制、语音/相机/真实模型必须回真机；`force-stop` 后无障碍要重新授权并可能留旧提示卡。**
- **JS 插件/提示词不在 Kotlin 编译里：改 `js/packages/*` 后必须重建 `engine.zip` 再 `assembleDebug`，否则 Gradle 可能显示 up-to-date、APK 里仍是旧 engine（曾出现 0.2.1-rc.5 旧 bundle 缺 prompt/hardline 新文案）；核对方法：`unzip -p toolchains/out/engine/engine.zip '*/plugin-guard/hardline.js' | grep display-move` 与 `engine-version.txt`。macOS 上 `build-engine.sh` 需 bash 4（`mapfile`）且 Homebrew `tar` 可能缺 liblzma；用 `/usr/bin/tar` 的 PATH 并已将脚本改为 `while read`（`2a1c1d3`）。
- Seen 1× (2026-12-15, `2a1c1d3` / `EngineHardline` 构建).
- `分析-仿真手机测试-2026-12-15/`：AVD `dsh_emu_api36`（API 36 arm64）上 Shizuku Ready、无障碍 Bound、`dsh-agent` display 2/3、Settings 虚拟屏、mock-llm 工具调用；PiP 拖动/缩放/记忆验收见 `验收截图-2026-12-15-PiP仿真机/`。
- Seen 1× (2026-12-15, 仿真机 `emulator-5554`).

**修复单处输入/焦点/返回栈控件缺陷时，必核对全仓兄弟控件（如 `Composer` 与共享 `DInput`、WebView 弹窗与主页面）并一次性收敛。**
- `#90` 修复硬件键盘方向键误切焦点时，`924a1ed` 仅改了 `Composer`，同日又在 `8cc43ef` 把设置/搜索/弹窗共用的 `DInput`（57 处调用点）同步迁至 `TextFieldState`；`#49` 登录页弹窗与网页历史返回栈亦分两轮才收口为单处理器（`333e73b` → `7c094e9`）。
- Seen 2× (2026-11-03, 2026-11-28).

**引擎兼容模式与崩溃恢复策略改动必须覆盖所有真实崩溃记录来源，且不得误伤附件处理等 Wasm 必需能力。**
- `#66` 初版兼容模式（`a85df2b`）在禁用 JIT 时影响了 Wasm 附件路径且漏计部分崩溃记录，随后在 `e69ff1a` 修正为保留 WebAssembly 并计入全部崩溃记录，由 `EngineNodeOptionsTest` 锁定；发版前复查再补齐启动阶段崩溃收集、重试前等待 `collectExits()` 及单短横/下划线 V8 别名（`-jitless`/`--no_expose_wasm`）拦截。
- Seen 2× (2026-12-13, 2026-12-14).

**在 `compileSdk 37` / `minSdk 29` 下严禁裸用 Android API 33+ 才加入的 JDK 10/11 标准库 API（`BigInteger.TWO`、`ByteArrayOutputStream.toString(Charset)`、`InputStream.readNBytes(Int)`），必用 API 29 安全替代。**
- 发版前全仓复查同批检出 3 处会在 Android 10–12 运行时抛 `NoSuchFieldError`/`NoSuchMethodError` 的高 API 误用：`Spake2.kt`（`BigInteger.TWO`）、`RemoteLaunch.kt`（`ByteArrayOutputStream.toString(Charsets.UTF_8)`）、`RemoteUi.kt`（`InputStream.readNBytes(65536)`）。
- Seen 1× (2026-12-14).

**凡拼接 Shell 命令、处理外部 URI/Intent、或对外暴露本地目录（SAF / 技能目录）时，必先做严格白名单/规范路径校验且禁用跟随符号链接的递归文件操作。**
- 发版前复查在 4 个跨边界入口检出同类隐患：`SystemTools.kt` `setting_get`/`setting_put` 未校验 namespace/key 且未引用 value（`uid 2000` 命令注入）、`SignInRouting.kt` 未拦截 `file:`/`content:`/`android-app:` 及非法 `package`、`WorkspaceProvider.kt` 递归删除/复制跟随目录内符号链接、`plugin-extensions/index.js` `agentsSkillDir` 未做 `path.resolve` 越界校验。
- Seen 1× (2026-12-14).

## 打包、发布与多会话集成

**构建产物选择必须显式、确定，禁止用 `find -name 'libnode.so*' | head -1` 这类通配符赌文件系统顺序。**
- CI run `49559164965` 编译 5984/5984 步成功后，`llvm-strip` 在 GitHub arm64 runner 上选到链接器生成的文本 `out/Release/lib/libnode.so.TOC` 而失败（本机 OrbStack 先命中真正的 `libnode.so`，因此本地全绿）。`native/build.sh` 改为显式 `out/Release/lib/libnode.so`，fallback 仅匹配精确 `libnode.so` 并 `LC_ALL=C sort`；回归守卫 `js/test/native-build-selection.test.mjs`。
- Seen 1× (2026-12-16).

**构建正式发布 APK 与 `update/latest.json` 时，`-Pdsh.engineOut` 必指向纯净输出目录，严禁夹带 `engine-build` 等构建中间产物，且必经 `make-update-manifest.py --expect-signer` 校验。**
**构建正式发布 APK 与 `update/latest.json` 时，`-Pdsh.engineOut` 必指向纯净输出目录，严禁夹带 `engine-build` 等构建中间产物，且必经 `make-update-manifest.py --expect-signer` 校验。**
- `v0.3.9` 首次发布（`503ed3e`、`e070891`）误把构建中间目录打进 APK，被迫重编并重推 `update/latest.json`（`2161b5f`）。
- Seen 1× (2026-11-03).

## 已晋升（门禁 / AGENTS.md）

- **所有页面返回交由 `NavHost` 接管，`BackHandler` 仅允许用于白名单内的瞬态浮层** → `BackHandlerAllowlistTest`（`app/src/test/java/io/github/jackwener/dsh/nav/BackHandlerAllowlistTest.kt`）。
- **已发布 Room 版本升级必提供原地 `Migration`，禁止静默清空用户会话** → `MigrationTest`（`app/src/test/java/io/github/jackwener/dsh/core/data/MigrationTest.kt`）+ `AGENTS.md` #3。
- **所有已发语言必在 `locales_config.xml` 登记且与默认 `values/strings*.xml` 保持 key 与占位符完全一致，非中文语种禁残留中文**（`e6a4e9d`、`ae15320`）→ `LocalesConfigTest` + `StringsParityTest`（`app/src/test/java/io/github/jackwener/dsh/core/platform/`）。
- **`js/packages/*` 的全部源码文件、入口导出与包目录必与 `package.json#files`、`engines.dsh` 及 `js/build-engine.sh` 的 `OUR_PKGS` 完全同步**（`6107d79` 漏打包 `engine-models.js`）→ `js/test/package-files.test.mjs`。
