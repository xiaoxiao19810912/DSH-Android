# Mika 控制流与界面迁移记录（2026-12-14）

本次把 Mika 的主屏/虚拟屏控制、无障碍悬浮按钮宿主、申请控制、虚拟屏输入、帧管线、胶囊卡片/扇形菜单与状态栏迁入 DSH。参照：
Mika-dev `cap/phone/a11y/UserAppHandoff.kt`、`task/TargetTaskReturn.kt`、`chat/ui/AgentPip.kt`、`chat/ui/InteractiveOperationScreen.kt`、
`run/ManualControl.kt`、`cap/phone/a11y/OverlayHost.kt`、`cap/phone/display/StatusBarWindows.kt`、`capsule/CapsuleArc.kt`、
`capsule/CapsuleArcOps.kt`、`capsule/CapsuleCardContent.kt`、`capsule/CapsuleContent.kt`。

## 当前状态

- 分支：`feat/mika-control-migration`（基于 `origin/main` `9dda8b0`），未合并、未推送 `main`。
- 代码提交：`4183fef`（模型工具/接管）、`bf66333`（申请控制/小窗/无障碍宿主/状态栏）、`80af7cf`、`8bc9172`（文档与收尾）、
  `08f02bb`（App 进程帧管线 + 状态栏主线程修复 + 无障碍判定修复）、`937edac`（Mika 胶囊 UI / 扇形菜单 / 手指控制 / 卡片）、
  `4058982`（浮层启动 Activity 的 shell 回退）。
- 未创建版本 tag、未改 `versionCode/versionName`、未发 release。
- 经用户明确允许，已于 2026-12-14 卸载正式版 `io.github.jackwener.dsh` 并安装本轮 debug 包（会丢 App 数据）。当前设备上运行的是 debug 包。

## 已实现

### 主屏 ↔ 虚拟屏

- 新增模型工具 `take_user_app` / `present_to_user`：
  - 同一任务窗口搬入当前会话的 agent screen，不重开、不丢当前页；
  - Android 拒绝搬运时在 agent screen 重开同一 App，并在工具结果说明页面可能没保留；
  - 只操作普通 App；桌面、DSH、SystemUI、选择器/锁屏不搬；
  - `present_to_user` 把 agent screen 当前任务搬回主屏并恢复声音。
- `fromUser` 标记用户来源任务：agent screen 空闲释放/关闭时优先搬回主屏；搬不回则不销毁内容。
- 保留 `hand_to_user` 的用户点击两阶段卡片（我来处理 / 处理好了等），行为对齐 Mika 的接管流。

### 申请控制与输入

- `ScreenControl`（`core/screen/ScreenControl.kt`）：
  - 用户点小窗手指按钮后，等待当前模型写屏动作结束再进入 Manual；若 10 秒排不空则放弃；
  - Requesting/Manual 期间模型写类屏幕工具体返回 `user_taking_control` / `user_in_control`，读类工具保留；
  - 控制期间持有 agent screen，不放空闲回收；会话切换、显示消失、关闭会话时结束；
  - 纯状态机 `ManualGate` 有单元测试。
- 对话页小窗 `AgentPip`（替代旧 `AgentPreview` 顶部条）：
  - 实时帧、拖动、收起/展开、贴边约束；
  - **手指形控制钮**（Mika `TouchControl` 形状）：灰色表示智能体操作，点一下进入 Manual 后变蓝并显示“你在操作 · 点击交回”，再点一下交回智能体；对应文案三语同步；
  - 取得控制后才开启触摸/滑动、返回、文字、语音；文字只输入虚拟屏焦点字段，不发送到聊天；语音复用 DSH 识别，填小窗草稿；
  - 目标 App 自己的相机/麦克风仍由它自己的界面使用，不新增 DSH CAMERA 权限；支持出错状态。

### 帧管线与虚拟屏状态栏

- App 进程 `core/screen/AgentDisplay.kt` + AIDL `createDisplayWithSurface`：
  - shell 把虚拟屏渲染到 App 的 ImageReader Surface；App 本地保留最新 RGBA 帧并节流生成 JPEG，供小窗、OCR、截图与保护页检测使用；
  - 旧 Shizuku 进程或 Surface 被拒绝时回退到 shell 自有 ImageReader（旧路径仍可用）；
  - 释放/重建时释放对应 reader 与 VirtualDisplay；帧不再跨 Binder 传 JPEG。
- 虚拟屏状态栏 `core/screen/StatusBarWindows.kt`（Mika-dev 适配）：
  - 真实窗口显示时间与电量百分比/电池条，系统截屏可见；
  - **主线程修复**：`attachStatusBar` 通过 `withContext(Dispatchers.Main.immediate)` 挂载，`StatusBarWindow.remove` 在后台线程调用时会投递回主线程等待；之前从工具协程直接 `addView` 导致静默失败，真机上完全没有状态栏；
  - 建屏后挂载，release/recreate 前移除；`SYSTEM_ALERT_WINDOW` 缺失时不阻塞建屏。
- 无障碍启用判定 `PermissionCatalog.a11yEnabled` 改为用 `ComponentName.unflattenFromString` 比较包名+类名，兼容系统保存的短组件名（`pkg/.service...`）。

### 无障碍悬浮按钮与胶囊 UI

- `FloatingBallController` 由 `DshAccessibilityService` 在无障碍连接期间启动；悬浮球、状态胶囊、卡片、扇形全部使用 `TYPE_ACCESSIBILITY_OVERLAY`；
  删除 `FloatingBallService` 前台服务及清单项；`floatingBall` 设置以 DSH 无障碍服务为前置；`SYSTEM_ALERT_WINDOW` 只用于虚拟屏状态栏。
- **Mika 风格球/胶囊**：`CapsuleBallView` 绘制 40dp 玻璃球（56dp 窗口留阴影边）、DSH 标志与状态环（工作中蓝色旋转弧、需要你橙色呼吸环、完成/失败/停止分别为绿/红/灰）；
  状态胶囊改为 40dp 高、圆角玻璃 pill，带状态圆点、状态色文字与描边。
- **Mika 风格子按钮扇形**：点击球/胶囊（未等待用户时）展开 `FloatingBallArc`，沿停靠边从球心生长：
  状态入口（进行中/刚结束，带任务标题）、问这一屏（截当前主屏）、说话（长按语音入口）、打字（快捷面板）、新对话、隐藏（关闭悬浮球设置并有提示）；
  点击空白或再点外面收起；展开时隐藏球/胶囊/卡片；DSH 自身截图隐藏扇形。
  - 这些入口会启动 Activity；HyperOS 会以 `Abort background activity starts` 拒绝 PendingIntent 的后台启动，所以先用 Shizuku/ADB shell 的 `am start`（uid 2000），无 shell 时再退回 `ActivityStarts`（`4058982`）。
- **胶囊卡片** `FloatingBallCard`：
  - 需要你处理时直接打开卡片；其他时候球/胶囊开扇形；扇形状态入口打开卡片；卡片打开时再点球关闭；
  - 卡片按状态显示：接管（Asking：跳过/我来处理；HandedOver：不做了/处理好了/我自己做完了）、审批（拒绝/允许一次/始终允许）、
    提问（选项多选/单选、上一题/跳过/打开会话/下一题/提交）、权限（拒绝/打开会话）、运行/结束（停止/打开会话），以及实时预览；
  - 卡片按钮调用与对话卡片相同的 `SessionStore` 方法，不引入第三套语义。

## 与 Mika 的差异（当前阶段未完全对齐的项）

- **胶囊卡片仍非逐项完整**：问题自由文本答案、权限内联授权/去授权、卡片内文本输入/语音输入尚未迁入；权限卡片目前“拒绝/打开会话”，自由文本问题回退到打开会话；卡片预览尚未在真机单独验收。
- **PiP 仍是 DSH 紧凑小窗布局**：手指控制、蓝色状态、状态栏与手动输入已对齐，但未搬 Mika `OperationScreenPane` 的完整工具栏（静音/返回/关闭/分栏/窗口尺寸等）。
- **扇形入口是 DSH 映射版**：仅“状态、问这一屏、说话、打字、新对话、隐藏”，未搬 Mika 的常用任务/收藏、小应用、语音通话、教 Mika、打开 Mika 及入口自定义/排序/拖拽；隐藏会关闭悬浮球设置，需在 DSH 设置重新开启。
- **无流式多指输入**：用户控制通过无障碍手势或 shell `input -d` 发出点击/拖动；Mika 的 AIDL 流式多指/按压通道未迁入。
- **无横竖屏/分栏 resize**：DSH 仍按主屏尺寸建固定虚拟屏；Mika 的 `resizeScreen`、两栏调整未迁入。
- **相机**：采用目标 App 自带的相机/权限界面；DSH 不注入伪造相机画面、不新增 CAMERA 权限。
- **状态栏内容**：仅时间/电量百分比/电池条，与 Mika `StatusBarWindows` 一致；无 5G/Wi-Fi/通知图标。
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

## 变更文件速查

- 工具/控制：`AgentScreen.kt`、`ScreenTools.kt`、`ScreenControl.kt`、`DshAccessibilityService.kt`
- 帧/状态栏：`AgentDisplay.kt`（新）、`IShellService.aidl`、`ShellUserService.kt`、`StatusBarWindows.kt`（新）
- 小窗/输入：`AgentPip.kt`、`HomeScreen.kt`、`ConversationViewModel.kt`
- 无障碍宿主/胶囊：`FloatingBallController.kt`、`FloatingBallCard.kt`（新）、`FloatingBallArc.kt`（新）、`CapsuleBallView.kt`（新）、`DshAccessibilityService.kt`
- 设置/权限：`PermissionCatalog.kt`、`SettingsScreen.kt`、`SettingsViewModel.kt`
- 资源：`dsw_touch_control_outline.xml`、`dsw_keyboard_outline.xml`、`dsw_eye_off_outline.xml`（新）、三语 `strings_agent_screen.xml` / `strings_capsule_arc.xml`
- 文档/提示：`AGENT-SCREEN-V2.md`、`ARCHITECTURE.md`、`plugin-guard/index.js`、`experience.js`
- 测试：`UserAppHandoffTest.kt`、`ScreenControlGateTest.kt`、`CapabilityListTest.kt`、`PermissionCatalogTest.kt`（新）、JS prompt/experience tests
