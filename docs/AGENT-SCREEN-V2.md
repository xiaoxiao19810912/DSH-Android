# 后台屏操作 App 2.0 设计

状态：设计稿（2026-10-30）。参考业界做法，按我们的架构（dsh 引擎 + App 能力桥 + Shizuku）重做。

## 0. 第一性原理

用户要的是“一句话交代，事情办成，不打扰我”。拆开是四件事：

1. **不占屏**：智能体在自己的屏上干活，用户照常用手机。
2. **看得准、做得对**：每一步都知道屏上有什么、上一步有没有生效。
3. **卡住时交给人，而不是硬闯或乱试**：登录、验证码、付款、禁止截屏的页面交给用户；同一件事反复失败就停下说明。
4. **看得见进度**：用户随时看到它在做什么、要不要自己出手。

从用户角度还有两条约束：
- **零配置**：模型不该管“屏幕编号”这类事，用户也不该先去开什么“实验功能”。
- **少弹窗**：延续 v0.1.3 默认完全权限的方向，这一层不新增确认。

## 1. 后台屏（转正，默认开启）

**现在**：`vscreen_start` 是实验工具，要模型自己建屏、自己传 `displayId`。
**改成**：后台屏由 App 管，模型不再看到屏幕编号。

- **自动建屏**：Shizuku 可用且设置“在后台屏操作 App”开着（默认开）时，会话里第一次 `app_launch` / `app_open_link` 就在后台屏打开。之后这个会话的 `screen_*` 默认作用于后台屏。会话空闲 10 分钟或 App 退出时释放。
- **模型只看到两个屏**：工具参数 `screen: "agent" | "main"`，默认 agent（有后台屏时）。需要用户当前屏的内容（“这个怎么回”）用 `main`。
- **没有 Shizuku**：退回主屏操作，`app_launch` 结果里明确写“在你的屏幕上操作”。设置页给一键引导装 Shizuku。
- **建屏参数**（Shizuku 侧，shell 身份）：
  - 基础：`PUBLIC | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | ROTATES_WITH_CONTENT | DESTROY_CONTENT_ON_REMOVAL`
  - Android 13+：`TRUSTED | OWN_DISPLAY_GROUP | ALWAYS_UNLOCKED | TOUCH_FEEDBACK_DISABLED`
  - Android 14+：`OWN_FOCUS | STEAL_TOP_FOCUS_DISABLED`（后台屏有独立焦点，不抢用户键盘）
  - 主屏保持最上层焦点（#77）：受信任的屏在它的任务回到前台时（启动 App、App 自己开新页面）会被系统挪到所有屏最上层；有独立焦点的后台屏此时就成了系统的“最上层焦点屏”，最近任务、返回/主页键和不指定屏的启动都落到后台屏上，主屏手势导航失效（vivo Android 16 实测）。Shizuku 服务在有这类后台屏时每 300ms 查一次焦点任务所在的屏（`getFocusedRootTaskInfo`），落在后台屏且主屏亮着时用 `focusTopTask(0)`（旧版 `setFocusedTask`）把焦点还给主屏，等同用户点了一下主屏。后台屏保留自己的焦点窗口，`input -d` 按键和文字照常送达。不去掉 `OWN_FOCUS`：去掉后后台屏只有在最上层时才有焦点窗口，按键注入要靠抢主屏焦点，问题反而更多。没有独立焦点的屏（Android 13）不做这件事，否则后台屏没有焦点窗口。
  - 输入法策略设为“只在后台屏本地显示”（`IWindowManager.setDisplayImePolicy`）。
  - 尺寸和密度同主屏。
  - **兼容模式（不受信任的后台屏，#60）**：`TRUSTED` 和 `OWN_DISPLAY_GROUP` 都要 `ADD_TRUSTED_DISPLAY`（signature 权限，AOSP 给 shell，但有的 ROM 没给，如华为 EMUI 14.2 / Android 12）。所有受信任的 flag 组都失败后，用 `PUBLIC | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | ROTATES_WITH_CONTENT | DESTROY_CONTENT_ON_REMOVAL`，再不行用 `PUBLIC | OWN_CONTENT_ONLY`。不加 `PRESENTATION`（会让别的 App 把后台屏当副屏投放内容）。
    - 一次 `SecurityException: Requires ADD_TRUSTED_DISPLAY …` 之后，Shizuku 服务把它记在内存和 `/data/local/tmp/dsh_vd_untrusted`（按 SDK + 系统指纹 + 本次开机），之后直接从不受信任的 flag 组开始，不再刷同样的异常；重启或系统升级后重新试一次。
    - 诊断信息：`agent screen: degraded (untrusted display: no ADD_TRUSTED_DISPLAY, SDK 31)`；全部失败时 `unsupported (…)`，原因在 `agent screen last failure`。“诊断”和设置项说明里写明限制。
    - 仍然可用：`am start --display`（shell 有 `INTERNAL_SYSTEM_WINDOW`）、`input -d` 注入、截帧、`ACTION_SET_TEXT` 输入。
    - 限制：
      - 输入法策略固定为“回退到主屏”（`setDisplayImePolicy` 对不受信任的屏会被拒，不再调用）：后台屏上的输入框获得焦点时，键盘会弹在用户屏幕上。输入文字本身不依赖键盘（`ACTION_SET_TEXT` / `input -d text`）。
      - 不受信任的屏只允许 `allowEmbedded` 的 Activity 由别的 App 启动上去：App 内跳到另一个 App（付款、分享）时，新 App 会落在主屏，由“跨 App 跳转回收”挪回（`moveRootTaskToDisplay` 在个别 ROM 上可能被拒，此时留在主屏）。
      - 没有独立的显示组 / 电源组：后台屏跟随主屏亮灭，不加专用唤醒锁；主屏熄灭时后台屏的调用返回 `agent_display_off`（与 Android 12 及以下相同），亮屏后恢复；“熄屏后重建”只在主屏亮着时做。
      - 没有独立焦点（`OWN_FOCUS` 需要受信任的屏）；没有系统栏；禁止截屏（`FLAG_SECURE`）的页面照旧是黑的，走接管。
- **静音**：后台屏上打开的 App 用 `appops set <pkg> PLAY_AUDIO ignore` 静音，原值记下，释放屏或 App 被挪到主屏时恢复；Shizuku 服务重启时先恢复残留。
- **用户正在主屏用同一个 App**：启动前检查。是的话不抢，结果里告诉模型“用户正在用 X”，由模型决定是等还是问用户。
- **实时小画面**：会话有后台屏时，对话页里浮着一块可拖动、可收起、可自由缩放并记忆大小的小窗（数据同对话，不抢主屏）；显示实时画面。用户点“申请控制”才能触碰/输入，点“继续”交还。切主屏/后台屏本身只走工具与接管卡片，不是小窗按钮（2026-12 Mika 对照改造）。2026-12-15 起：未接管时整窗任意非控件区域（标题/预览/状态/空白）都能拖；底部手柄缩放 104–300dp、顶部放大/还原、全局 `agent_pip` 记忆；收起按钮 36dp 热区，折叠态 44dp 圆钮保留。
- **空闲释放（2026-12-15）**：`AgentScreen` 在 DSH 前台不空闲释放，并刷新 `lastUsed`；否则“问这一屏”的 `fromUser` App 会在停任务 10 分钟后被 `release` 搬回主屏、置前并强制横屏（真机 06:00:05 事故）。残留：DSH 退后台 10 分钟后仍可能交还置前；后续需不置前/确认/保留策略。

## 2. 接管与交还

- **新工具 `hand_to_user(reason, kind)`**：kind = login / captcha / payment / secure_page / choose / other。
- **流程**：
  1. App 发“需要你处理”通知 + 对话里一张卡片：原因、[我来处理] [跳过]。
  2. 点“我来处理”：把后台屏最上面的任务挪到主屏（`IActivityTaskManager.moveRootTaskToDisplay`，挪“最上面的任务”是因为登录/付款页常开在另一个任务里），恢复声音。
  3. 卡片变成 [处理好了] [我自己做完了] [不做了]。
  4. “处理好了”：把任务挪回后台屏，智能体重新读屏再继续。“我自己做完了”：只读屏核实、不再操作。“不做了”：结束这一步。
- **自动触发**：
  - 后台屏上连续两帧全黑且有 App 窗口 → 判为禁止截屏页，直接走接管（不让模型盲点）。
  - 现有主屏的 FLAG_SECURE 检测保留。
- **跨 App 跳转回收**：后台屏上点了某个按钮后 3 秒内，主屏前台出现了一个用户没主动打开的 App（比如跳去支付宝付款），就把它挪回后台屏。只挪不重开，保住“谁打开的它”。系统选择框（“用哪个 App 打开”）留在主屏，提示用户选。

## 3. 读屏与动作

### 2.1 Mika 对照：接管当前 App、申请控制与输入扩展

- **模型工具**：`take_user_app` 把用户主屏当前 App 的同一个任务搬进当前会话的后台屏，停在原页；系统拒绝搬运时退回在后台屏重开同一个 App，并在结果里说明页面可能没保留。`present_to_user` 把后台屏当前任务搬回主屏，保留任务/页面。
- **人工切换**：`hand_to_user` 卡片仍是用户点“我来处理 / 处理好了”的路径；无障碍胶囊没有单独的切屏按钮。
- **申请控制（手指钮）**：虚拟屏小窗里的手指形控制钮是用户进入手动控制的唯一入口（对齐 Mika `TouchControl`）。灰色表示智能体操作、点一下变蓝表示“你在操作 · 点击交回”，再点一下交回智能体。申请时等模型当前的写屏动作结束；期间和手动期间模型写类屏幕工具返回 `user_in_control` / `user_taking_control`，读类工具仍可读；离开会话、屏幕消失、退出小窗对应进程时释放控制锁。
- **输入扩展**：只有取得控制后，小窗才开放触摸/滑动、返回、文字输入和语音听写。文字只进虚拟屏焦点输入框（不发送到聊天），语音结果进小窗草稿再由用户提交；目标 App 自己的相机/麦克风仍走它自己的界面。2026-12-15 起：打字/说话/新对话/问这一屏都打开 DSH 主界面新会话；voice 请求带目标会话，旧 Composer 不消费、旧请求不跨会话自动听写；Talk 旧/新双启动“语音识别正忙”修复（真机语音复验待做）。**未实现**小窗“权限帮助”按钮（Shizuku `pm grant` 仅顶层包、显式点击）；目标 App 缺 CAMERA/RECORD_AUDIO 时走自身弹窗。**仿真机已验证主路径**：Camera2 在虚拟屏打开，Manual 推进自身引导/定位权限后相机预览正常、快门生成 JPEG 到 `/sdcard/DCIM/Camera`；录像/麦克风、真机与权限帮助仍未验。
- **无障碍胶囊**：由 `DshAccessibilityService` 承载（TYPE_ACCESSIBILITY_OVERLAY），旧的悬浮球前台服务已删除；悬浮球（Mika 玻璃球 + 状态环）、状态胶囊（玻璃 pill + 状态点）、卡片与扇形菜单都在无障碍服务连接期间存在，设置关闭时隐藏。点球/胶囊：等待用户处理时直接开任务卡片，其他时候开扇形入口（状态、问这一屏、说话、打字、新对话、隐藏）；双击仍发当前屏。胶囊不新增自定义切屏按钮。2026-12-15 起扇形四个动作全部切 DSH **主界面**：问这一屏先 `takeUserApp(新会话)` 把当前 App 移入虚拟屏、打开主界面并聚焦输入（Home/DSH 无法搬时只开新对话并 Toast）；说话/打字/新对话开主界面新会话并触发 voice/focus；长按球也走主界面 voice（新建会话，语义待确认）。
- **状态栏**：2026-12-15 起镜像真机状态栏（Mika-dev `StatusBarWindows` 思路 + 真机适配）：`rawScreenshot` 主屏顶栏 → 中位亮度 mask → 按虚拟 App 顶部亮度深浅着色（时间/通知/5G/Wi-Fi/电池/充电）；只在 DSH 前台采集，1s 首帧重试、5s 刷新；透明图标层、DSH 前台无 SystemUI insets 时 App 顶部内容可能靠近（Settings 干净，Mi 账号页有重叠）；仍不是真正 SystemUI，彩色通知图标单色化、时间最多滞后 5s。窗口优先 `TYPE_ACCESSIBILITY_OVERLAY`（避开 HyperOS `TYPE_APPLICATION_OVERLAY` 0.8 alpha 限幅），回退应用 overlay；系统截屏可见，释放屏前移除。窗口必须先 `withContext(Dispatchers.Main.immediate)` 再 `addView`，并在主线程 `removeViewImmediate`，否则工具协程上会静默失败。
- **帧管线**：`createDisplayWithSurface` 把 App 进程 `AgentDisplay` 的 ImageReader Surface 交给 shell；最新 RGBA 帧本地保存，供小窗/截图/OCR/保护页检测；旧 Shizuku 进程或 Surface 被拒绝时回退 shell 自有 reader。
- **未迁 / 约束**：后台屏仍是每会话一块、10 分钟回收（DSH 前台不回收）；不搬 Mika 的任务队列/无超时；不搬 Mika 的聊天/教学/小应用；Mika 的虚拟屏 resize/横竖屏与流式多指输入尚未迁入；胶囊卡片自由文本、权限内联授权与卡片预览完整动作尚未逐项迁完；Ask/新会话与旧会话并发、截屏预算/裁剪/去重、相机录像/麦克风实测与权限帮助未做（见 `分析-斗地主任务-2026-12-15/分析报告.md` §6）。`app_launch(screen=main)` 的误导语义已修：已在虚拟屏的 App 会返回 `app_on_agent_screen` 拒绝并指向 `present_to_user`/`screen:"agent"`。跨会话所有权已加（`0073a77`）：App 在别的会话虚拟屏时，`app_launch`/`app_open_link`/`app_send_intent` 返回 `app_on_other_agent_screen` 且不新建空屏，`take_user_app` 不抢占；显式搬屏 shell 命令 `am start --display`/`am display move-*`/`am task` 已由 plugin-guard hardline 硬拦截（`b6ae1db`，需重建 engine 才生效，当前 `EngineHardline` 包已含）。Ask 入口（`openAskScreen`）在别的会话 Running/Approval/Question 时会被拒绝并拉回活跃会话（`b148c7a`，不新建/不搬 App）；语音/打字/新对话入口仍可新建；完整租约/接管、非 `am` 搬屏路径仍未做。

### 3.1 稳定编号
- 编号从纯数字改成 `e1, e2…`，**相邻两次读屏里没变的元素沿用同一个编号**（按 类名+文字+描述+资源 id 匹配，位置漂移在 48px 内）。模型手里的编号不会因为一次刷新全部作废。
- 用了已消失的编号：按原特征在当前屏重新找，找到就用并提示，找不到才报错。

### 3.2 只发差异
- 动作后的读屏：变化不大时只发“新增 / 消失 / 改变”的元素和前台 App，标明“其余不变”。页面切换（前台 App 或大半元素变了）才发全屏。
- `screen_read` 永远发全屏。

### 3.3 文字识别兜底
- 随 APK 带 Google ML Kit 离线文字识别（中文 + 拉丁，bundled 模型，约 +8MB）。
- 触发：控件树里可读文字太少（自绘界面、Flutter、游戏、WebView 没暴露），或模型传 `ocr: true`。
- 输出：每行文字 + 点击中心坐标，编号 `t1, t2…`，可直接给 `screen_tap`。
- 禁止截屏的页面不识别。

### 3.4 动作效果
每个动作的结果都报实际效果，而不只是“已点击”：
- **没反应**：点击前后界面指纹（元素文字哈希）相同 → `效果：界面没有变化`。
- **输入核对**：已有，保留。
- **频率限制**：动作后新出现“操作过于频繁 / 已达上限 / 稍后再试 / too many / limit reached”一类文字 → `效果：App 提示操作太频繁`，并让模型停下告诉用户。
- **跳到别的 App**：报“已切到 X”。

### 3.5 防打转
App 侧按会话统计，提醒文字附在工具结果后面，到上限时拒绝执行并要求模型停下汇报：

| 信号 | 提醒 | 叫停 |
|---|---|---|
| 同一动作 + 同一目标（最近 16 次内） | 3、6 次 | 12 次 |
| 动作连续没效果 | 3、6、9 次 | 12 次 |
| 界面没变时重复读屏 | 5、8 次 | 12 次 |
| 连续失败 | 2、4 次 | 8 次 |

用户插话、新一轮对话时清零。

## 4. App 使用知识包

- 自己编写 18 个常用 App 的使用知识（`APP.md`，纯事实：界面结构、入口、易混点）。
- 放在 App 资源 `assets/knowledge/apps/<id>/APP.md`，构建时生成“包名 → 知识”索引并校验格式。
- **自动给**：会话里第一次进入某个有知识的 App（`app_launch` 或读屏发现前台换了）时，把知识正文附在那次工具结果后面。每份每个会话只给一次，每轮最多 3 份。
- **工具 `app_guide(app)`**：按名字或包名查。
- 网站知识（`SITE.md`）这次不做，先做 App。
- **App 经验库**（本机学到的，比内置知识更准）：`app_note` 记一句话的界面事实（入口 / 易错 / 事实），成功的回合自动记下点击路线（只用元素文字，≤6 步，不含输入和坐标），回合顺利结束后可再用一次简短的模型调用总结 0–3 条。首次进入 App 时本机经验排在内置知识前面（最多 12 条，超出时按和本轮请求的相关度挑）；App 更新后标为旧版本。设置 → 能力 → App 经验 可查看和清空。

## 5. 防风控节奏

- **对外动作识别**：点击目标文字是“发送 / 提交 / 发布 / 评论 / 打招呼 / 投递 / 关注 / 回复 / send / submit / post / reply”一类。
- **节奏**：同一个 App 里，第一次不等；之后两次之间随机隔 8–20 秒，越密越长，最多 30 秒。等待在执行前进行，结果里注明“为避免被 App 判为机器操作，等了 N 秒”。
- 配合 3.4 的频率限制检测：App 提示太频繁就停。
- 不是安全确认，不弹窗。

## 6. 体验

- **悬浮球状态**：悬浮球由无障碍服务承载（不再需要悬浮窗权限/前台服务）；Mika 风格玻璃球带状态环（工作中蓝弧、需要你橙色呼吸环、结束绿/红/灰），状态胶囊带状态点。智能体在后台屏干活时显示“干活中”；需要用户时点球直接开接管/审批/提问卡片。设置里的“悬浮球”现在以 DSH 无障碍服务开启为前提。
- **单击/双击悬浮球**：单击展开 Mika 风格扇形入口（状态入口、问这一屏、说话、打字、新对话、隐藏）；有急事时单击直接开卡片。双击把当前这一屏（截图 + 文字）发进最近的对话，打开快捷面板等用户补一句话；长按说话保留。
- **虚拟屏小窗**：对话页浮窗显示实时画面与虚拟屏状态栏；手指控制钮进入手动控制后变蓝，再点交回；控制期间才开放文字/语音/摄像头相关操作。
- **每轮小结**：轨迹视图顶部一行：用时、工具调用次数、Token、首次反馈时间（引擎已有的数据）。

## 7. 改动清单

| 层 | 文件 | 改动 |
|---|---|---|
| Shizuku 侧 | `IShellService.aidl`、`ShellUserService.kt` | 建屏 flag 按版本；输入法策略；`moveTaskToDisplay`；任务查询（某屏最上面的任务、主屏前台）；帧变化查询 |
| 后台屏管理 | 新 `core/capability/AgentScreen.kt` | 每会话一块屏：懒创建、空闲释放、静音账本、小画面帧流 |
| 读屏 | `DshAccessibilityService.kt`、新 `ScreenModel.kt` | 结构化节点、稳定编号、差异、指纹 |
| 识别 | 新 `ScreenOcr.kt` | ML Kit 中文+拉丁 |
| 工具 | `ScreenTools.kt`、`AppTools.kt`、`VirtualScreenTools.kt` | `screen` 参数替代 `displayId`；效果报告；`hand_to_user`；`take_user_app`/`present_to_user`；`app_guide`；删掉 `vscreen_start/stop` |
| 守卫 | 新 `ActionGuard.kt` | 防打转 + 防风控节奏 |
| 接管 | `SessionStore.kt`、`Slots.kt` | 接管卡片三态、挪屏 |
| 知识 | `assets/knowledge/`、新 `AppKnowledge.kt` | 索引 + 自动注入 |
| 界面 | `HomeScreen`、`AgentPip`、`AgentPipSizing`、`AgentPipPrefs`、`FloatingBallController`、`TrajectoryView` | 虚拟屏小窗（整窗拖动/缩放记忆/放大还原/36dp 收起）、申请控制/输入、无障碍悬浮球状态/扇形/卡片、每轮小结 |
| 状态栏 | `StatusBarWindows`、`AgentDisplay.topLuma`、`AgentScreen.attachStatusBar` | 主屏真实状态栏镜像（无障碍 overlay、深浅着色、5s 刷新、失败回退） |
| 测试/工具 | `AgentPipSizingTest`、`AgentPipPrefsTest`、`AgentDisplayRecoveryTest`、`分析-*`、`验收截图-*` | 尺寸/偏好/idle guard 单测；仿真机 AVD/mock-llm/runbook；斗地主与仿真机报告 |
| 提示词 | `plugin-guard` | 屏幕操作一节：后台屏、接管、效果、知识 |

## 8. 真机验收（@kabi）

1. 装 Shizuku 授权后，“打开设置，看一下电池电量”：在后台屏完成，主屏不动，对话页有小画面。
2. 后台屏操作时在主屏打字：键盘不被抢（Android 16 机型）。
3. 后台屏打开有声音的 App：没有声音；挪到主屏后声音恢复。
4. 让它打开一个需要登录的 App：出现接管卡片和通知 → 我来处理 → App 到主屏 → 处理好了 → 回到后台屏继续。
5. 同一个按钮故意点不动（禁用按钮）：结果报“界面没有变化”，3 次提醒，12 次前停下。
6. 一个自绘界面的 App（如某游戏或 Flutter App）：读屏走文字识别，能按 t 编号点击。
7. 打开微信（或任一有知识的 App）：第一次进入时结果里附了知识。
8. 连续“发送”三次：第二、三次前有 8–20 秒间隔。
9. 不装 Shizuku：退回主屏操作，结果写明。
10. 悬浮球：干活中 / 需要你两种状态；双击把当前屏发进对话。
11. 小窗：能拖动/收起；手指控制钮初始灰色，点一下变蓝并显示“你在操作 · 点击交回”；此时触摸/文字/语音生效，模型写屏工具返回 user_in_control；再点手指变回灰色并恢复智能体操作。申请前输入控件不可用。
12. 状态栏：用 `dumpsys SurfaceFlinger --display-id` 取虚拟屏 id 后 `screencap -d` 能看到顶部时间/电量；释放屏后窗口消失、无残留。
13. 胶囊 UI：球/胶囊符合 Mika 玻璃样式与状态环；单击展开扇形（问这一屏/说话/打字/新对话/隐藏），点空白收起，球在扇形展开时隐藏。
14. **2026-12-15 PiP（仿真机已验）**：Auto 下从预览区、标题、状态、空白都能拖动整窗；按钮（收起/放大/手指/输入）点击不误拖；Manual 下预览 tap/swipe 注入、标题/状态仍可拖。收起按钮 36dp 热区；折叠态 44dp 圆钮可展开；底部手柄缩放 156→211.89dp、顶部放大/还原、force-stop 重启后仍记忆 212dp；手动 Mode 输入/返回/麦克风待真机复验。
15. **2026-12-15 状态栏（真机镜像 + 仿真机观察）**：Settings 虚拟屏顶栏镜像真机时间/通知/5G/Wi-Fi/电池/充电；浅色页深色图标、无灰底；`ACCESSIBILITY_OVERLAY` 不受 0.8 alpha 限幅；`dsh-agent` 150px 顶栏；Mi 账号页无 insets 的重叠为已知限制；深色/彩色 App、DSH 后台、`FLAG_SECURE` 回退待真机矩阵复验。
16. **2026-12-15 问这一屏/说话/打字/新对话**：全部切 DSH 主界面；问这一屏当主屏有普通 App 时移入新会话虚拟屏（PiP）；Home/DSH 时 Toast + 新对话；说话/打字自动触发 voice/focus；长按语音行为变化待确认；双击发当前屏仍 QuickActivity。
17. **2026-12-15 空闲释放/语音串话（单测 + 分析）**：DSH 前台静置 >10min 不交还；`fromUser` 后台交还仍可能置前（残留）；此前语音请求跨会话残留导致 Ask 自动听写，已改 target session；真机语音复验待做。
18. **2026-12-15 斗地主任务**：双会话抢屏、首次模型搬主屏、空闲交还置前、高频截屏/长思考托管等见 `分析-斗地主任务-2026-12-15/分析报告.md`；修复建议已列 P0。
19. **仿真机**：AVD `dsh_emu_api36`（API 36 arm64）可跑 DSH+Shizuku+无障碍+虚拟屏+mock 工具链；HyperOS/语音/相机/真实模型需真机；详见 `分析-仿真手机测试-2026-12-15/仿真手机测试可行性.md`。
20. **2026-12-15 `app_launch(screen=main)` 拒绝（`bdae032`，仿真机已验）**：Settings 已在当前会话虚拟屏时，`app_launch(screen=main)` 返回 `app_on_agent_screen`，主屏仍是 DSH、Settings 留在虚拟屏/PiP，无全屏/旋转；`LaunchPolicyTest` 5 条、JS prompt 14/14；跨会话任务所有权仍待做。
21. **2026-12-15 虚拟屏内相机（仿真机验证主路径）**：Camera2 在 dsh-agent 打开；Manual NEXT → 自身定位权限；允许后预览正常、快门生成 `IMG_20261215_063554/063603.jpg` 到 `/sdcard/DCIM/Camera`；PiP 实时显示；未验录像/麦克风/真机/权限帮助。证据 `验收截图-2026-12-15-Camera仿真机/`。
22. **2026-12-15 跨会话所有权（`0073a77`，仿真机已验）**：会话 A 打开 Settings，会话 B 再对同一 App `app_launch(screen=agent)` → `app_on_other_agent_screen`；agent display 仍 1 个（未新建）、A 的 Settings/PiP 未被抢；`take_user_app` 同包跨会话拒绝（未单独仿真）。证据 `验收截图-2026-12-15-Ownership仿真机/`。
23. **2026-12-15 shell 搬屏硬拦截（`b6ae1db`）**：`bash`/`adb_shell`/`termux_run` 的 `am start --display`、`am display move-*`、`am task move/focus/resize` 被 `HARDLINE_BLOCKED`；普通 `am start`/`force-stop` 仍放行；JS `hardline+prompt+guard-ask` 107/107（四文件合计 112）；engine 重建后内容已核对。**app 内 E2E 通过**：mock 调 `adb_shell am start --display 0` → `HARDLINE_BLOCKED (rule: display-move)`，无新增 display、任务未动（`验收截图-2026-12-15-Hardline仿真机/`）；仅此路径 E2E，其余由单测覆盖。
24. **2026-12-15 Ask 活跃会话拦截（`b148c7a`）**：别的会话 Approval/Question/Running（子代理计 root）时点“问这一屏”→ Toast + 拉回活跃会话，不新建会话、不移动当前 App；`AskConflictTest` 5/5；**仿真机 E2E 通过**（06:50：`slow task` Running + 悬浮球 Ask → 回到同一会话，无新会话/无 agent display/Settings 未搬，`验收截图-2026-12-15-AskGuard仿真机/`）；仅 Running E2E；语音/打字/新对话入口未加同一拦截。
25. **2026-12-15 fromUser 不 idle 交还（`633e4a4`）**：`idleReleaseDue(..., ownsUserTask=true)` 返回 false；单测通过；仿真机 `IdleHold` 启动正常；行为代价（后台长期占屏/不自动回主屏）已记录；真机 10 分钟未复跑。
26. **2026-12-15 截屏预算/去重（`3dfbf9c`）**：`ScreenCaptureBudgetTest` 5/5（每回合 3 张、同回合同帧去重不占预算、新回合重置、无 turn key 连续回合、SHA-256）；`ShotBudget` APK 已装仿真机；mock 两次 capture 正常；上限/重复在 app 内未单独造场景。
27. **2026-12-15 截屏裁剪（`67196c4`）**：`screen_capture(x,y,width,height)` 裁剪；caption 给 `tap = origin + image*scale`；mock `crop capture` 实测返回 `image 1080x1000 = screen 1080x2400 cropped to x=0, y=400... imageY*1.000 + 400`；`ScreenCaptureCropTest` 5/5；`ShotCrop` APK 已装仿真机；未验真实模型是否主动使用；结构化牌面/guide/倒计时 OCR 未做。
