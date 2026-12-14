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
- Seen 2× (2026-11-24, 2026-12-13).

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

**构建正式发布 APK 与 `update/latest.json` 时，`-Pdsh.engineOut` 必指向纯净输出目录，严禁夹带 `engine-build` 等构建中间产物，且必经 `make-update-manifest.py --expect-signer` 校验。**
- `v0.3.9` 首次发布（`503ed3e`、`e070891`）误把构建中间目录打进 APK，被迫重编并重推 `update/latest.json`（`2161b5f`）。
- Seen 1× (2026-11-03).

## 已晋升（门禁 / AGENTS.md）

- **所有页面返回交由 `NavHost` 接管，`BackHandler` 仅允许用于白名单内的瞬态浮层** → `BackHandlerAllowlistTest`（`app/src/test/java/io/github/jackwener/dsh/nav/BackHandlerAllowlistTest.kt`）。
- **已发布 Room 版本升级必提供原地 `Migration`，禁止静默清空用户会话** → `MigrationTest`（`app/src/test/java/io/github/jackwener/dsh/core/data/MigrationTest.kt`）+ `AGENTS.md` #3。
- **所有已发语言必在 `locales_config.xml` 登记且与默认 `values/strings*.xml` 保持 key 与占位符完全一致，非中文语种禁残留中文**（`e6a4e9d`、`ae15320`）→ `LocalesConfigTest` + `StringsParityTest`（`app/src/test/java/io/github/jackwener/dsh/core/platform/`）。
- **`js/packages/*` 的全部源码文件、入口导出与包目录必与 `package.json#files`、`engines.dsh` 及 `js/build-engine.sh` 的 `OUR_PKGS` 完全同步**（`6107d79` 漏打包 `engine-models.js`）→ `js/test/package-files.test.mjs`。
