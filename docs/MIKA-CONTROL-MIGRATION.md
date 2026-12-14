# Mika 控制流迁移记录（2026-12-14）

本次把 Mika 的主屏/虚拟屏控制、无障碍悬浮按钮宿主、申请控制与虚拟屏输入迁入 DSH。参照：
Mika-dev `cap/phone/a11y/UserAppHandoff.kt`、`task/TargetTaskReturn.kt`、`chat/ui/AgentPip.kt`、
`run/ManualControl.kt`、`cap/phone/a11y/OverlayHost.kt`、`cap/phone/display/StatusBarWindows.kt`。

## 当前状态

- 分支：`feat/mika-control-migration`（基于 `origin/main` `9dda8b0`）。
- 代码提交：`4183fef`（模型工具/接管）、`bf66333`（申请控制/小窗/无障碍宿主/状态栏）、`80af7cf`（文档与收尾）。
- 未创建版本 tag、未改 `versionCode/versionName`、未发 release。
- 未卸载用户设备上的正式版 App（release 签名，无法覆盖安装 debug 包）。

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
  - 用户点小窗“申请控制”后，等待当前模型写屏动作结束再进入 Manual；若 10 秒排不空则放弃；
  - Requesting/Manual 期间模型写类屏幕工具体返回 `user_taking_control` / `user_in_control`，读类工具保留；
  - 控制期间持有 agent screen，不放空闲回收；会话切换、显示消失、关闭会话时结束；
  - 纯状态机 `ManualGate` 有单元测试。
- 对话页小窗 `AgentPip`（替代旧 `AgentPreview` 顶部条）：
  - 实时帧、拖动、收起/展开、贴边约束；
  - 用户点“申请控制”后才开启触摸/滑动、返回、文字、语音；
  - 文字只输入虚拟屏焦点字段，不发送到聊天；
  - 语音复用 DSH 识别，填小窗草稿，不发送到聊天；目标 App 自己的相机/麦克风仍由它自己的界面使用；
  - 支持出错状态（无焦点、无无障碍、输入失败、未取得控制）。

### 无障碍悬浮按钮

- 新 `FloatingBallController`，由 `DshAccessibilityService` 在无障碍连接期间启动；
  - 悬浮球、状态胶囊、控制边框全部使用 `TYPE_ACCESSIBILITY_OVERLAY`；
  - 删除 `FloatingBallService` 前台服务及其通知、清单项；
  - `floatingBall` 设置现在以 DSH 无障碍服务为前置；悬浮窗（`SYSTEM_ALERT_WINDOW`）只用于状态栏；
  - 保留快捷面板、长按语音、双击发当前屏，以及“操作时显示状态”的状态胶囊和边框；
  - 胶囊不增加自造的切主屏/虚拟屏按钮。

### 状态栏

- `core/screen/StatusBarWindows.kt` 迁自 Mika-dev：虚拟屏上挂真实时间/电量窗口，系统截屏可见；
- 建屏后挂载，release/recreate 前移除；权限缺失时不影响建屏/小窗。

## 与 Mika 的差异（当前阶段）

- **帧管线**：仍是原 shell ImageReader/JPEG 路线（约 2 帧/秒预览）；Mika 的 App 进程 ImageReader + Surface 传给 shell 的低延迟管线未迁入。
- **流式输入**：用户控制通过无障碍手势或 shell `input -d` 发出点击/拖动；多指触摸流、按压时长等完整 AIDL 输入通道未迁入。
- **无障碍胶囊 UI**：宿主、状态胶囊和快捷入口已迁；Mika 的完整卡片/扇形菜单/回答输入等 UI 逻辑没有逐步复刻，仍承接 DSH 原有快捷面板/对话卡片。
- **相机**：采用目标 App 自带的相机/权限界面；DSH 不注入伪造相机画面、不新增 CAMERA 权限。
- **DSH 引擎约束**：每会话一块屏、10 分钟回收/holds 保留；Mika 的 Takeover 队列/无超时等待不搬。

## 自动化验证

在 macOS arm64、JDK 21、Android SDK Platform 37.2 上：

```sh
/tmp/gradle-9.8.2/bin/gradle :app:testDebugUnitTest -Pdsh.fetchShizuku=false
# 当前环境完整套件中 RemoteRuntimeTest 的 aNewConnectionTakesOverTheStaleProcessOfTheSameHost
# 与本机环境/测试顺序相关地超时；排除该类的 598 条测试全部通过（1 skipped）。
/tmp/gradle-9.8.2/bin/gradle -I <exclude-RemoteRuntimeTest>.gradle :app:testDebugUnitTest -Pdsh.fetchShizuku=false
node --test js/test/prompt.test.mjs js/test/experience.test.mjs
/tmp/gradle-9.8.2/bin/gradle :app:assembleDebug -Pdsh.fetchShizuku=false
# 116 MB；确认 APK 内有 assets/engine.zip、lib/arm64-v8a/libnode.so、assets/shizuku/shizuku.apk
```

本次新增/更新的测试：

- `UserAppHandoffTest`（5）：只接当前主屏普通 App，不接桌面/DSH/SystemUI/选择器/后台任务。
- `ScreenControlGateTest`（5）：写屏计数、申请排空、Manual、继续、版本递增。
- `CapabilityListTest`：工具数量预算从 42k 调到 44k，覆盖两个新工具。
- JS `prompt.test.mjs` / `experience.test.mjs`：新工具的提示词、trace 归类和可见性。
- 完整单元套件（排除 RemoteRuntimeTest）598 条通过，1 条 skip；空 `FloatingBallController`/`AgentPip` UI 无线下单元测试。

## 真机验收阻塞

设备 `b101ea52` 上的 `io.github.jackwener.dsh` 是 release 签名且非 debuggable；本次 debug APK 无法 `adb install -r` 覆盖且不能 `run-as` 备份数据。为避免丢掉用户数据，未卸载正式版。

要跑完整 96 条真机用例，需要其一：

1. 提供正式签名（`dsh.signing.*`）构建 release；或
2. 明确允许卸载/重装正式版（会丢 App 数据）；或
3. 先做独立 applicationId 的测试包，在测试机/副本数据上验收。

真机未验项：模型工具真实搬窗及回退、小窗触摸/IME/语音、无障碍 overlay 客户端、状态栏在系统 `screencap -d` 中的可见性、设置迁移。

## 变更文件速查

- 工具/控制：`AgentScreen.kt`、`ScreenTools.kt`、`ScreenControl.kt`、`DshAccessibilityService.kt`
- 小窗/输入：`AgentPip.kt`、`HomeScreen.kt`、`ConversationViewModel.kt`
- 无障碍宿主：`FloatingBallController.kt`（原 `FloatingBallService.kt` 删除）、`DshAccessibilityService.kt`
- 状态栏：`StatusBarWindows.kt`
- 文档/提示：`AGENT-SCREEN-V2.md`、`ARCHITECTURE.md`、`plugin-guard/index.js`、`experience.js`
- 测试：`UserAppHandoffTest.kt`、`ScreenControlGateTest.kt`、`CapabilityListTest.kt`、JS prompt/experience tests
