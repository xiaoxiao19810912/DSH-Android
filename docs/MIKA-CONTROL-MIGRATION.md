# Mika 控制流与界面迁移记录（2026-12-14，2026-12-15 追加）

本次把 Mika 的主屏/虚拟屏控制、无障碍悬浮按钮宿主、申请控制、虚拟屏输入、帧管线、胶囊卡片/扇形菜单与状态栏迁入 DSH。参照：
Mika-dev `cap/phone/a11y/UserAppHandoff.kt`、`task/TargetTaskReturn.kt`、`chat/ui/AgentPip.kt`、`chat/ui/InteractiveOperationScreen.kt`、
`run/ManualControl.kt`、`cap/phone/a11y/OverlayHost.kt`、`cap/phone/display/StatusBarWindows.kt`、`capsule/CapsuleArc.kt`、
`capsule/CapsuleArcOps.kt`、`capsule/CapsuleCardContent.kt`、`capsule/CapsuleContent.kt`。

## 当前状态

- 分支：`feat/mika-control-migration`（基于 `origin/main` `9dda8b0`），未合并、未推送 `main`。
- 代码提交：`4183fef`（模型工具/接管）、`bf66333`（申请控制/小窗/无障碍宿主/状态栏）、`80af7cf`、`8bc9172`（文档与收尾）、
  `08f02bb`（App 进程帧管线 + 状态栏主线程修复 + 无障碍判定修复）、`937edac`（Mika 胶囊 UI / 扇形菜单 / 手指控制 / 卡片）、
  `4058982`（浮层启动 Activity 的 shell 回退）、`5b377f4`（扇形入口切 DSH 主界面 + 状态栏镜像真机，WIP）、
  `99caaa3`（PiP 全区域拖动/缩放记忆/放大还原 + 空闲释放前台保护 + 语音目标会话）、`2149646`、`27495d8`（文档同步）。
- 未创建版本 tag、未改 `versionCode/versionName`、未发 release；版本仍为 `0.3.11` debug。
- 经用户明确允许，已于 2026-12-14 卸载正式版 `io.github.jackwener.dsh` 并安装本轮 debug 包（会丢 App 数据）。当前真机仍是 debug 包。
- 产物：旧基线 `DSH-Android-Mika控制-调试-2026-12-14.apk`（`1479e869…`）、WIP `…-2026-12-15-WIP.apk`（`3fa5001d…`）、
  PiP 包 `…-2026-12-15-PiP.apk`（`2506defe…`）、`…-LaunchGuard.apk`（`9b6c224f…`）、`…-Ownership.apk`（`10579198…`，旧 engine）、当前 `…-2026-12-15-ShotCrop.apk`（`2e25426c…`，06:55 构建，engine `0.2.2-rc.5-a524f44dd0b`；`ShotBudget` `088da8f4…`/`IdleHold` `8e461130…`/`AskGuard` `c5db772b…` 保留）。**最新包已装 Android 16 仿真机；真机仍是 `3fa5001d` 的旧 WIP，本轮未动真机。**

## 已实现

### 主屏 ↔ 虚拟屏

- 新增模型工具 `take_user_app` / `present_to_user`：
  - 同一任务窗口搬入当前会话的 agent screen，不重开、不丢当前页；
  - Android 拒绝搬运时在 agent screen 重开同一 App，并在工具结果说明页面可能没保留；
  - 只操作普通 App；桌面、DSH、SystemUI、选择器/锁屏不搬；
  - `present_to_user` 把 agent screen 当前任务搬回主屏并恢复声音。
- `fromUser` 标记用户来源任务：agent screen 空闲释放/关闭时优先搬回主屏；搬不回则不销毁内容。
- 保留 `hand_to_user` 的用户点击两阶段卡片（我来处理 / 处理好了等），行为对齐 Mika 的接管流。
- **`app_launch(screen=main)` 遇到已在虚拟屏的 App（2026-12-15 `bdae032`）**：不再假装“已在用户屏打开”；`ActivityLauncher` 查 `agent.displays`+`tasks()`，命中即拒绝并返回 `app_on_agent_screen`，说明是当前会话还是其他会话的虚拟屏，指向 `present_to_user`（先问用户）或继续 `screen:"agent"`，并明确不要用 `adb_shell/am start --display`、`am display`、`am task` 搬任务。主屏启动的 `confirm()` 改为检查 `packageOn(0)`（而非全局 foregroundPackage）；agent 屏仍用 `confirmOn(displayId)`。`agentTaskOn` 纯函数有 `LaunchPolicyTest` 5 条。**未做**：完整任务所有权注册/租约/接管确认（`present_to_user` 仍显式搬回置前）。
- **跨会话虚拟屏 App 所有权（2026-12-15 `0073a77`）**：`AgentScreen.agentTaskOwner` 按 `displays`+`tasks()` 找包 owner；`app_launch`/`app_open_link`/`app_send_intent` 在 `screen:agent` 遇到 **其他会话** 虚拟屏上的同一 App 时返回 `app_on_other_agent_screen` 拒绝，且在 `target(create=true)` 之前检查，不新建空屏；`screen:main` 沿用 `app_on_agent_screen`；`take_user_app` 遇到其他会话已拥有同包 App 时返回 `app_on_other_agent_screen` 不抢占。`LaunchPolicyTest` 6 条。**Ask 并发保护（2026-12-15 `b148c7a`）**：`FloatingBallController.openAskScreen` 在创建新会话/搬 App 之前查 `AgentStatus.activeAskConflict`（Approval > Question > Running，子代理计入 root）；若有活跃会话，则 Toast 提示并**把该会话拉到前台**，不新建会话、不移动当前 App。这直接堵住事故 05:46:58 的起点（42c 仍在跑时 Ask 又建 7f15 并搬走游戏）。`AskConflictTest` 5 条。**仍未做**：语音/打字/新对话入口在别的会话运行时仍可新建会话（它们不搬当前 App，冲突面较小）；完整租约/交接确认。Ask 端到端已验证（见下）。
- **Shell 搬屏硬拦截（2026-12-15 `b6ae1db`）**：`plugin-guard/hardline.js` 新增 `display-move` 规则；`bash`/`adb_shell`/`termux_run` 中出现 `am start --display`、`am display move-*`、`am task move/focus/resize`、`am stack move` 等显式搬屏/任务命令会被 `HARDLINE_BLOCKED` 拒绝（仅拦截显式搬屏，不拦普通 `am start`/`force-stop`）；提示词 hardline 列表与 `hardline.test.mjs` 已覆盖。**注意**：`b6ae1db` 的 JS 变动只有在重建 `engine.zip` 并重打包 APK 后才生效——此前 LaunchGuard/Ownership APK 用的还是旧 engine（`0.2.1-rc.5`，不含提示词/hardline 新文案）；当前 `EngineHardline` 已验证 engine 内含 `display-move` 与两处 prompt 文案。

### 申请控制与输入

- `ScreenControl`（`core/screen/ScreenControl.kt`）：
  - 用户点小窗手指按钮后，等待当前模型写屏动作结束再进入 Manual；若 10 秒排不空则放弃；
  - Requesting/Manual 期间模型写类屏幕工具体返回 `user_taking_control` / `user_in_control`，读类工具保留；
  - 控制期间持有 agent screen，不放空闲回收；会话切换、显示消失、关闭会话时结束；
  - 纯状态机 `ManualGate` 有单元测试。
- 对话页小窗 `AgentPip`（替代旧 `AgentPreview` 顶部条）：
  - 实时帧、**未接管时整窗任意非控件区域按住即可拖动**（标题/预览/状态/空白；Manual 时预览让给虚拟屏触控注入，标题/状态仍可拖）、贴边约束；
  - **自由缩放与记忆**：底部缩放手柄（宽 104–300dp、高随帧比例，按屏幕/实测 chrome 拟合），顶部“放大/还原”按钮一键最大化；宽度/最大化状态全局存 `agent_pip` SharedPreferences（跨会话/进程；长按手柄或放大按钮恢复默认 156dp）；收起按钮 28dp → 36dp 热区 + 18dp 图标，折叠态 44dp 圆钮保留；
  - 无 frame 时按 0.46 比例；窄窗 Manual 操作行自动切图标按钮；未做双指 pinch（避免抢 Manual 注入/整窗拖动）。
  - **手指形控制钮**（Mika `TouchControl` 形状）：灰色表示智能体操作，点一下进入 Manual 后变蓝并显示“你在操作 · 点击交回”，再点一下交回智能体；对应文案三语同步；
  - 取得控制后才开启触摸/滑动、返回、文字、语音；文字只输入虚拟屏焦点字段，不发送到聊天；语音复用 DSH 识别，填小窗草稿；
  - 语音/打字入口现在统一打开 DSH 主界面新会话：`HomeViewModel.requestListen(targetSessionId)` 带目标会话，只有新会话 Composer 会消费；MainActivity 将 pendingSession/pendingNew/pendingComposer 合并为一个顺序 effect，避免旧 Composer 抢启动或旧请求跨会话自动听写；长按球语音也走主界面（会新建会话，待确认是否保留）；
  - 目标 App 自己的相机/麦克风仍由它自己的界面使用，不新增 DSH CAMERA 权限；支持出错状态；**未实现“权限帮助”按钮**（目标 App 缺 CAMERA/RECORD_AUDIO 时走其自身权限弹窗；见“差异”）。

### 帧管线与虚拟屏状态栏

- App 进程 `core/screen/AgentDisplay.kt` + AIDL `createDisplayWithSurface`：
  - shell 把虚拟屏渲染到 App 的 ImageReader Surface；App 本地保留最新 RGBA 帧并节流生成 JPEG，供小窗、OCR、截图与保护页检测使用；
  - 旧 Shizuku 进程或 Surface 被拒绝时回退到 shell 自有 ImageReader（旧路径仍可用）；
  - 释放/重建时释放对应 reader 与 VirtualDisplay；帧不再跨 Binder 传 JPEG。
- 虚拟屏状态栏 `core/screen/StatusBarWindows.kt`（Mika-dev 适配）：
  - **2026-12-15 起改为镜像真机状态栏**：`DshAccessibilityService.rawScreenshot()` 截主屏顶栏（不隐藏浮层、不闪球），`maskStatusBar` 取中位亮度做背景 mask，`AgentDisplay.topLuma` 按虚拟 App 顶部亮度选深/白图标；时间、通知、5G/Wi-Fi、电池、充电图标跟随主屏；只在 DSH 前台时采集，避免采到其他 App 顶栏或浮层；首帧重试 1s、之后 5s 刷新。
  - 窗口优先 `TYPE_ACCESSIBILITY_OVERLAY`（用无障碍 service 的 display context），规避 HyperOS 对 `TYPE_APPLICATION_OVERLAY` 的 **alpha 0.8 限幅**；失败回退应用 overlay（旧自绘条，仍 0.8）；主线程 add/remove 生命周期保持。
  - 高度取 `max(framework status_bar_height, 5.4%)`（本机 150px）；透明图标层、不画底色，浅色页深色图标、深色页白图标；旧 143px「深底+时间+电量」改为首帧前/截图失败回退。
  - 已知限制：虚拟屏无 SystemUI insets，App 顶部内容可能贴近/压到状态栏（Settings 首页干净，Mi 账号页返回/扫描按钮会靠近）；不是真正 SystemUI，时间/网络最多滞后 5s、彩色通知图标会单色化；DSH 后台时保留旧镜像/回退。
  - **主线程修复**：`attachStatusBar` 通过 `withContext(Dispatchers.Main.immediate)` 挂载，`StatusBarWindow.remove` 在后台线程调用时会投递回主线程等待；建屏后挂载，release/recreate 前移除；`SYSTEM_ALERT_WINDOW` 缺失时不阻塞建屏。
- 无障碍启用判定 `PermissionCatalog.a11yEnabled` 改为用 `ComponentName.unflattenFromString` 比较包名+类名，兼容系统保存的短组件名（`pkg/.service...`）。

### 无障碍悬浮按钮与胶囊 UI

- `FloatingBallController` 由 `DshAccessibilityService` 在无障碍连接期间启动；悬浮球、状态胶囊、卡片、扇形全部使用 `TYPE_ACCESSIBILITY_OVERLAY`；
  删除 `FloatingBallService` 前台服务及清单项；`floatingBall` 设置以 DSH 无障碍服务为前置；`SYSTEM_ALERT_WINDOW` 只用于虚拟屏状态栏。
- **Mika 风格球/胶囊**：`CapsuleBallView` 绘制 40dp 玻璃球（56dp 窗口留阴影边）、DSH 标志与状态环（工作中蓝色旋转弧、需要你橙色呼吸环、完成/失败/停止分别为绿/红/灰）；
  状态胶囊改为 40dp 高、圆角玻璃 pill，带状态圆点、状态色文字与描边。
- **Mika 风格子按钮扇形**：点击球/胶囊（未等待用户时）展开 `FloatingBallArc`，沿停靠边从球心生长：
  状态入口（进行中/刚结束，带任务标题）、问这一屏、说话、打字、新对话、隐藏（关闭悬浮球设置并有提示）；
  **2026-12-15 用户反馈后改为全部切 DSH 主界面**：问这一屏先 `AgentScreen.takeUserApp(新会话 id)` 把当前主屏 App 移入新会话虚拟屏，再打开 `MainActivity`（`EXTRA_SESSION=id`，`EXTRA_COMPOSER=type` 聚焦，PiP 显示该 App）；Home/DSH 自身无法搬时释放槽位并提示 `ball_arc_ask_no_app`、开新对话；说话/打字/新对话打开主界面新会话，说话带 `EXTRA_COMPOSER=voice`，打字带 `type`。长按球语音复用主界面 voice（会新建会话）。双击发当前屏仍走 QuickActivity 截图（本轮未改）。
  点击空白或再点外面收起；展开时隐藏球/胶囊/卡片；DSH 自身截图隐藏扇形。
  - 这些入口会启动 Activity；HyperOS 会以 `Abort background activity starts` 拒绝 PendingIntent 的后台启动，所以先用 Shizuku/ADB shell 的 `am start`（uid 2000），无 shell 时再退回 `ActivityStarts`（`4058982`）。
- **胶囊卡片** `FloatingBallCard`：
  - 需要你处理时直接打开卡片；其他时候球/胶囊开扇形；扇形状态入口打开卡片；卡片打开时再点球关闭；
  - 卡片按状态显示：接管（Asking：跳过/我来处理；HandedOver：不做了/处理好了/我自己做完了）、审批（拒绝/允许一次/始终允许）、
    提问（选项多选/单选、上一题/跳过/打开会话/下一题/提交）、权限（拒绝/打开会话）、运行/结束（停止/打开会话），以及实时预览；
  - 卡片按钮调用与对话卡片相同的 `SessionStore` 方法，不引入第三套语义。

## 与 Mika 的差异（当前阶段未完全对齐的项）

- **胶囊卡片仍非逐项完整**：问题自由文本答案、权限内联授权/去授权、卡片内文本输入/语音输入尚未迁入；权限卡片目前“拒绝/打开会话”，自由文本问题回退到打开会话；卡片预览尚未在真机单独验收。
- **PiP 仍是 DSH 紧凑小窗布局**：手指控制、蓝色状态、状态栏、手动输入、整窗拖动、自由缩放/放大/还原已对齐；但未搬 Mika `OperationScreenPane` 的完整工具栏（静音/返回/关闭/分栏）、Mika expanded 全屏压暗模式、双击/边缘吸附与弹簧、双指 pinch（用底部手柄 + 放大按钮替代）。
- **扇形入口是 DSH 映射版**：仅“状态、问这一屏、说话、打字、新对话、隐藏”，未搬 Mika 的常用任务/收藏、小应用、语音通话、教 Mika、打开 Mika 及入口自定义/排序/拖拽；隐藏会关闭悬浮球设置，需在 DSH 设置重新开启。
- **无流式多指输入**：用户控制通过无障碍手势或 shell `input -d` 发出点击/拖动；Mika 的 AIDL 流式多指/按压通道未迁入。
- **无横竖屏/分栏 resize**：DSH 仍按主屏尺寸建固定虚拟屏；Mika 的 `resizeScreen`、两栏调整未迁入（PiP 自身可缩放，虚拟屏分辨率不变）。
- **相机/麦克风**：采用目标 App 自带的相机/权限界面；DSH 不注入伪造相机画面、不新增 CAMERA 权限。**未实现小窗“权限帮助”按钮**（Shizuku `pm grant` 仅对顶层包、显式点击）；目标 App 缺 `CAMERA`/`RECORD_AUDIO` 时走它自己的权限弹窗。**仿真机已验证主路径**：Camera2 在 dsh-agent 虚拟屏打开，Manual 触摸推进自身引导/定位权限，允许定位后**相机预览正常**、点快门后缩略图出现，并在 `/sdcard/DCIM/Camera` 生成 JPEG（`IMG_20261215_063554/063603.jpg`）；DSH 不注入假相机、不新增 CAMERA 权限。录像/麦克风录音、真机相机与权限帮助按钮仍未验（`验收截图-2026-12-15-Camera仿真机/`）。
- **状态栏**：2026-12-15 起改为镜像主屏真实状态栏（时间、通知、5G/Wi-Fi、电池、充电；自适应深浅图标）。仍不是 SystemUI、无 insets；彩色通知图标单色化、时间最多滞后 5s；DSH 后台时保留旧镜像/回退。
- **空闲交还残留**：DSH 退后台后 10 分钟，`fromUser` 任务仍会被 `release` 搬回主屏并置前；需后续不置前/确认策略。
- **跨会话/同包互斥（部分修复，剩余 P0）**：`bdae032` 修 `screen:main` 误导；`0073a77` 加 App 在别的会话虚拟屏时的 `app_launch`/`take_user_app` 拒绝（`app_on_other_agent_screen`）且不新建空屏。**仍缺**：语音/打字/新对话入口在别的会话运行时仍可新建会话（不搬当前 App，冲突面较小）；完整任务租约/交接确认；`adb_shell am start --display`/`am display move-*`/`am task` 等显式搬屏命令已在 plugin-guard hardline 硬拦截（`b6ae1db`，需新 engine 才生效；已随 `EngineHardline`/`AskGuard`/`IdleHold` 打包），但非 `am` 路径（如 `cmd activity` 等）未穷尽；`present_to_user`/显式停止仍会搬回主屏并置前；`fromUser` 屏幕后台不再自动 idle 释放（`633e4a4`），可能长期占屏。
- **截屏/长时操作策略**：无图片预算/去重/裁剪/倒计时提醒/游戏 guide；模型可能高频截屏并因长思考触发游戏托管（分析报告 §4/§6.4）。
- **DSH 引擎约束**：每会话一块屏、10 分钟回收/holds 保留；不搬 Mika 任务队列/无超时等待。

## 验证结果（2026-12-14）

### 自动化

- `:app:testDebugUnitTest -Pdsh.fetchShizuku=false`（排除本环境固有的 `RemoteRuntimeTest`）：**600 条通过、1 skipped、0 failed**。
  - 新增 `PermissionCatalogTest` 2 条：短/全组件名、其他服务/前缀/空值。
  - `RemoteRuntimeTest.aNewConnectionTakesOverTheStaleProcessOfTheSameHost` 在本机单独运行也超时（与本轮无关）。
- `node --test js/test/prompt.test.mjs js/test/experience.test.mjs`：**13/13 通过**。
- `:app:assembleDebug -Pdsh.fetchShizuku=false`：成功，APK 输出 `DSH-Android-src/app/build/outputs/apk/debug/app-debug.apk`（118 MB，123,705,338 bytes，sha256 前缀 `1479e869d110510a`；含 `assets/engine.zip`、arm64 原生库、内置 Shizuku 资源）。

### 真机（`b101ea52`，Xiaomi 25113PN0EC / Android 17）

已执行：

- 用户授权后卸载正式版、安装 debug 包；通过 debug-only `files/debug.key` 导入测试用模型 Key；Shizuku 授权、无障碍开启、`SYSTEM_ALERT_WINDOW` 允许。
- 用户实际操作“虚拟屏打开闲帮赚，完成任务”：模型在 **agent screen**（`screen=agent`）操作，主屏显示 DSH 对话/小窗；
  PiP 显示 `AgentDisplay` 实时帧；用户触碰“申请控制”后模型写屏被拒（对话中明确报告“被切到人工控制状态，操作被阻止”），会话最终由用户点“结束”收尾。
- 新会话“虚拟屏打开设置并等待 12 秒”：虚拟屏显示设置；`dsh-agent` display 11 存在；`screencap` 用 SurfaceFlinger 虚拟屏 id 截到设置与顶部状态栏（22:44 / 100% / 电池条）；PiP 内也能看到状态栏。
- 状态栏窗口：`dsh-status-bar-11` 真窗口挂在 display 11，高 143px；`screencap -d 11` 报 Display Id not valid，改用 `dumpsys SurfaceFlinger --display-id` 的虚拟屏 id 后成功。
- 扇形：单击球后出现 5 个入口（问这一屏、说话、打字、新对话、隐藏），图标+标签沿停靠边排布；点空白收起；球/胶囊在扇形展开时隐藏。
- 扇形动作（shell 回退后）：问这一屏打开带当前桌面截图的 QuickActivity；说话打开 QuickActivity 并显示“正在听…”；打字打开 QuickActivity；新对话把 DSH MainActivity 拉到前台；隐藏关闭悬浮球设置并弹提示。
- 手指控制：小窗初始为灰色手指，点一下变蓝、文案“你在操作 · 点击交回”并出现文字/语音/返回控件；再点手指恢复灰色、“智能体操作 · 点击接管”。

尚未逐项真机验证：

- 状态入口（含标题）未在运行中单独截图验收。
- 胶囊卡片（最终版）的审批、接管、权限、运行/结束动作与实时预览未逐项在真机点验；问题卡片在较早调试构建上验证过选项与提交结构。
- 横竖屏/尺寸变化、多指、权限撤销、DSH 自身截图隐藏扇形等矩阵项未验（右停靠扇形已通过截图/点击验证）。

## 验证结果（2026-12-15 追加）

### 自动化

- 单元测试：`:app:testDebugUnitTest`（排除 host-broken `RemoteRuntimeTest`）**655 passed / 1 skipped / 0 failed**；
  新增 `AgentPipSizingTest` 25 项、`AgentPipPrefsTest` 8 项、`AgentDisplayRecoveryTest` 的 `idleReleaseWaitsUntilDshIsInTheBackground`、`LaunchPolicyTest` 6 项（`screen=main` 冲突 + 跨会话 owner）、`AskConflictTest` 5 项（Approval/Question/Running/子代理/空闲）、`ScreenCaptureBudgetTest` 5 项（上限/去重/新回合/无 turn key/哈希）、`ScreenCaptureCropTest` 5 项（裁剪/钳制/边界）。
- JS：`node --test js/test/prompt.test.mjs js/test/experience.test.mjs` **14/14**；`hardline.test.mjs + prompt + guard-ask` 共 **107/107**（含 `display-move` 正反例、受限 `am` 允许例）；四个 JS 文件合计 **112/112**。
- **Engine 重建（2026-12-15 06:41）**：`js/build-engine.sh` 在 macOS bash 3.2 下因 `mapfile` 失败（且 Homebrew `tar` 链接的 liblzma 缺失，改用 `/usr/bin/tar` 的 PATH）；已把 `mapfile` 改为 `while read` 兼容（`2a1c1d3`），成功重建 engine `0.2.2-rc.5-a524f44dd0b`（sha256 `cbfb33c6…`），替换原先 `0.2.1-rc.5-a3222e7ad23` 的旧 bundle。**旧 LaunchGuard/Ownership APK 不含新提示词/hardline；只有当前 `EngineHardline` 包包含。**
- 构建：`:app:assembleDebug -Pdsh.fetchShizuku=false` 成功；当前 APK `DSH-Android-Mika控制-调试-2026-12-15-ShotCrop.apk`（149,775,301 bytes，sha256 `2e25426cb64a7c60a6e8b98555a0482faea69c1d634aa0abc62f59cc72730da7`，engine 同 `0.2.2-rc.5-a524f44dd0b`）；`ShotBudget` `088da8f4…`/`IdleHold` `8e461130…`/`AskGuard` `c5db772b…`/`EngineHardline` `f0b8db3e…`/Ownership `10579198…`/LaunchGuard `9b6c224f…`/PiP `2506defe…` 保留。

### 真机（`b101ea52`，2026-12-14 基线，仍有效）

- 2026-12-14 已验：虚拟屏帧/PiP、申请控制/Manual 互斥、胶囊/扇形/手指控制、HyperOS shell 启动回退、旧版状态栏窗口/系统截屏。
- 2026-12-15 用户真机操作暴露并已修复/分析：状态栏镜像与 0.8 alpha、问这一屏搬虚拟屏+新会话、空闲释放交还导致 06:00:05 全屏、语音跨会话自动听写、斗地主任务双会话抢屏/托管/高频截屏（详见 `分析-斗地主任务-2026-12-15/分析报告.md`）。

### 仿真机（`emulator-5554`，AVD `dsh_emu_api36`，Android 16 arm64，2026-12-15）

- 冷启动约 47s；装 DSH `3fa5001d` WIP 与 `2506defe` PiP 包；Shizuku 13.6.0 adb 模式 Ready、无障碍 Bound、Overlay 允许；
- 建 `dsh-agent` display 2/3（TRUSTED/OWN_DISPLAY_GROUP/OWN_FOCUS），Settings 在虚拟屏，PiP 实时显示，`screen_read`/`screen_tap` 工作；mock-llm 驱动工具链；
- **PiP 验收**（`验收截图-2026-12-15-PiP仿真机/说明.md`）：预览区拖动整窗、收起/展开、手柄缩放 156→211.89dp、放大/还原、`force-stop` 重启后记忆 212dp、Manual 蓝色接管/输入区、Manual 预览滑动不移动窗口、标题栏仍可拖；
- **`app_launch(screen=main)` 拒绝验收（`bdae032`）**：仿真机先 `open settings on virtual screen`（Settings 在 dsh-agent、PiP 正常），再发 `open settings on main screen`（mock 调 `app_launch {"screen":"main"}`）；工具返回 `Error: [app_on_agent_screen] ...`，主屏仍是 DSH、Settings 仍在虚拟屏，无全屏/旋转；证据 `验收截图-2026-12-15-LaunchGuard仿真机/`。
- **相机主路径（仿真机已验证）**：Camera2 在虚拟屏打开，Manual 推进引导/定位权限，允许后预览正常、快门生成 JPEG 到 `/sdcard/DCIM/Camera`；证据 `验收截图-2026-12-15-Camera仿真机/`。录像/麦克风/真机未验。
- **跨会话所有权验收（`0073a77`）**：仿真机会话 A 打开 Settings（agent display 7），新会话 B 再 `open settings on virtual screen` → 返回 `Error: [app_on_other_agent_screen] ...`，`dsh-agent` 仍只有 1 个、B 未新建空屏；证据 `验收截图-2026-12-15-Ownership仿真机/`。**该截图来自旧 engine 的 Ownership 包**；当前 `EngineHardline` 包已启动验证（新 engine 正常开机/首页），并完成 **hardline app 内端到端**（见下）。
- **Hardline app 内端到端（2026-12-15 06:44）**：新会话 `move task to main display` → mock 加载 `system` 工具后调 `adb_shell {"command":"am start --display 0 -n com.android.settings/.Settings"}` → DSH 返回 `Error: HARDLINE_BLOCKED (rule: display-move): ...`，命令未执行、无新增 display、主屏/任务未变；证据 `验收截图-2026-12-15-Hardline仿真机/`。仅此一路径在 app 内验证；`am display move-*`/`am task` 由同一规则 + JS 单测覆盖，非 `am` 搬屏路径未穷尽。
- **Ask 并发保护（`b148c7a`）**：`AskConflictTest` 5/5；**运行中+悬浮球 Ask 端到端通过（06:50）**：打开悬浮球后启动 `slow task`（mock 先 `load_tools` 再 sleep 45s，会话 `Thinking…`）→ 切到 Settings → 扇形点“Ask about this screen” → 3s 后回到同一个运行中会话，无新会话、无新 `dsh-agent`、Settings 未被搬走（`验收截图-2026-12-15-AskGuard仿真机/`）。仅验证 Running；Approval/Question 由单测覆盖；语音/打字/新对话入口未加同一拦截。
- **IdleHold（`633e4a4`）**：`AgentDisplayRecoveryTest` 增加 `ownsUserTask=true` 不 idle 释放断言；单测 645/1 skipped/0 failed；`IdleHold` APK 已装仿真机、启动/无障碍 Bound 正常；真机 10 分钟实等未复跑；`fromUser` 屏幕长期保留的取舍见上。
- **Ask 运行中 E2E（`b148c7a`，06:50）**：仿真机开悬浮球（Settings → General → Floating button）→ `slow task` 运行中（`Thinking…`）→ 扇形“Ask about this screen” → 回到同一运行中会话；无新会话/无虚拟屏/Settings 未搬；证据 `验收截图-2026-12-15-AskGuard仿真机/`。仅 Running；Approval/Question 单测覆盖。
- **截图预算（`3dfbf9c`，06:52）**：`ScreenCaptureBudgetTest` 5/5；`ShotBudget` APK 已装仿真机；mock `dup capture` 集成下两次 `screen_capture` 正常返回图片（DSH 界面两次不同，未触发去重；上限未在 app 内造 4 次场景）；同回合重复帧/第 4 张的拒绝由单测覆盖。
- **截图裁剪（`67196c4`，06:55）**：mock `crop capture` 调 `screen_capture(x=0,y=400,width=1080,height=1000)` → `image 1080x1000 = screen 1080x2400 cropped to x=0, y=400... imageY*1.000 + 400`；`ScreenCaptureCropTest` 5/5；`ShotCrop` APK 已装仿真机；证据 `验收截图-2026-12-15-ShotCrop仿真机/`；未验真实模型是否主动使用裁剪。
- 仿真机不能复现 HyperOS 后台启动/overlay alpha/语音/相机/真实模型；真实模型需 Key；虚拟屏 `screencap -d` 不可用。详见 `分析-仿真手机测试-2026-12-15/仿真手机测试可行性.md`。

## 变更文件速查

- 工具/控制：`AgentScreen.kt`、`ScreenTools.kt`、`ScreenControl.kt`、`DshAccessibilityService.kt`
- 帧/状态栏：`AgentDisplay.kt`（新）、`IShellService.aidl`、`ShellUserService.kt`、`StatusBarWindows.kt`（新）
- 小窗/输入：`AgentPip.kt`、`AgentPipSizing.kt`（新）、`AgentPipPrefs.kt`（新）、`HomeScreen.kt`、`ConversationViewModel.kt`、`MainActivity.kt`
- 无障碍宿主/胶囊：`FloatingBallController.kt`、`FloatingBallCard.kt`（新）、`FloatingBallArc.kt`（新）、`CapsuleBallView.kt`（新）、`DshAccessibilityService.kt`
- 设置/权限：`PermissionCatalog.kt`、`SettingsScreen.kt`、`SettingsViewModel.kt`
- 资源：`dsw_touch_control_outline.xml`、`dsw_keyboard_outline.xml`、`dsw_eye_off_outline.xml`（新）、三语 `strings_agent_screen.xml` / `strings_capsule_arc.xml`
- 文档/提示：`AGENT-SCREEN-V2.md`、`ARCHITECTURE.md`、`plugin-guard/index.js`、`experience.js`
- 测试：`UserAppHandoffTest.kt`、`ScreenControlGateTest.kt`、`CapabilityListTest.kt`、`PermissionCatalogTest.kt`、`AgentPipSizingTest.kt`（新）、`AgentPipPrefsTest.kt`（新）、`AgentDisplayRecoveryTest.kt`（补）、JS prompt/experience tests
- 2026-12-15 报告/证据：`分析-斗地主任务-2026-12-15/分析报告.md`、`分析-仿真手机测试-2026-12-15/仿真手机测试可行性.md`、`验收截图-2026-12-15-PiP仿真机/`、`验收截图-2026-12-15-LaunchGuard仿真机/`、`验收截图-2026-12-15-Camera仿真机/`、`验收截图-2026-12-15-Ownership仿真机/`
- 2026-12-15 新增：`ActivityLauncher.kt`（`agentTaskOwnerOf`/`confirm` on display 0/`app_on_agent_screen`/`app_on_other_agent_screen`）、`AgentScreen.kt`（`agentTaskOwner`/`take_user_app` 跨会话拒绝）、`LaunchPolicyTest.kt`、`Tool.kt`/`AppTools.kt`（app_launch 说明）、`plugin-guard/index.js`（display moves/timed apps 护栏）、`plugin-guard/hardline.js`（display-move 硬拦截）、`js/test/prompt.test.mjs`、`js/test/hardline.test.mjs`、`js/build-engine.sh`（macOS bash 3.2 兼容）、`FloatingBallController.kt`/`AgentStatus.kt`（Ask 活跃会话拦截）、`strings_capsule_arc.xml`（三语 busy 文案）、`AskConflictTest.kt`、`AgentScreen.kt`（`fromUser` 不 idle 交还）、`ScreenCaptureBudget.kt`/`ScreenTools.kt`（每回合截屏上限+去重+可选裁剪）、`ScreenCaptureBudgetTest.kt`、`ScreenCaptureCropTest.kt`
