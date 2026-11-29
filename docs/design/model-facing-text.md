# 模型可见文本：设计提案

**基于 `4ee7ff4bd` 的设计提案。** 对象是模型实际读到的全部文字：系统提示各段、工具描述与参数、注入对话的事件文本，以及压缩等辅助任务的提示。上一轮已改过 Bot 的角色段（`thread-context.ts` 的 `botProfile`），本稿处理其余部分。

这是方向，不是脚本。代码里有更合适的位置或形态时，跟着代码走，并记下原因。写给模型的文字沿用同一条原则：写事实、代价和真实边界，不写规则、案例、固定流程或精确数字。

## 现状与体量

| 部分 | 位置 | 观察 |
| --- | --- | --- |
| 系统提示 | [render.ts](../../packages/web/application-host/lib/agent-resources/render.ts) 的默认开头、`conversation_content`、`communication`；[thread-context.ts](../../packages/web/application-host/lib/kernel/thread-context.ts) 的 Bot 段；[child_capabilities.rs](../../kernel/crates/varin-kernel/src/child_capabilities.rs) 的协作段；[harness-presets.ts](../../packages/protocol/src/harness-presets.ts) 的预设片段 | Bot 会话合计几千字符 |
| 工具定义 | 内核 `run_tools::builtin_definitions`、[extension-builtins](../../packages/extension-builtins/src/)、[tool_disclosure.rs](../../kernel/crates/varin-runtime/src/tool_disclosure.rs) 的网关 | Bot 直接声明的内核工具约六万字符，加上扩展工具约七万多，是每次请求的大头 |
| 注入事件 | 报告、消息、日程触发、工作事件（`catalog_bot_reports.rs`、`catalog_child_delivery.rs`、`catalog_calendar.rs`、`catalog_bot_work_events.rs` 等） | 都带"不是用户指令或权限"的边界说明，合理 |
| 辅助提示 | 压缩（[context_job.rs](../../kernel/crates/varin-runtime/src/context_job.rs)）、记忆整理（`memory-organizer.ts`）、网页阅读辅助与搜索路由（`web-retrieval-assistance.ts`） | 措辞克制，边界清楚 |

工具体量是临时导出 `run_tools::builtin_schemas`（全部 `ToolKind`，Bot 与 Goal 开启）后统计的。单个最大的是 `follow_up`，约一万四千字符，其中注册分支占大半；其次是 `file_read` 的参数结构。`read_thread`、`send` 的描述各约一千五百字符。

## 一、时间

**现状。** 设置里的"附带时间信息"（`harness.context.messageTime`）打开后，每条用户消息后面跟一行 `Message sent at: <本地时间> [<时区>]`，作为环境事实存进历史，同一轮的工具调用沿用它（[catalog_execution.rs](../../kernel/crates/varin-runtime/src/catalog_execution.rs) 的 `sentTime`，[thread-message-time.ts](../../packages/web/application-host/lib/kernel/thread-message-time.ts)）。这一行一条输入只出现一次，写进历史后不再变化，不影响缓存前缀。

缺口：

- **默认关闭**（[harness-settings.ts](../../packages/protocol/src/harness-settings.ts) 的 `messageTime`）。
- **只覆盖用户消息。** Bot 很多轮次由报告回送、日程触发、事件送达、闲置提醒开启，这些输入后面没有时间。日程触发只带 `observedAtMs` 毫秒数。
- **`follow_up` 的 `at` 触发要求绝对 Unix 毫秒。** 模型要自己换算，容易算错。日历定义已经支持 IANA 时区和 cron（[scheduled-tasks](../../packages/web/application-host/lib/scheduled-tasks/DOCUMENTATION.md)），这里落后了。

方向：

- 开启一轮的非用户输入，也在后面带同一行时间，记录的是送达时间，用同一个时区设置。
- 默认改为开启。开关保留：时间和时区会随请求发给模型服务商，这可能是当初默认关闭的原因。
- `follow_up` 的时刻接受带偏移或时区的 ISO 8601 时间和相对时长，受理时换算成绝对时刻，结果里回显本地时间，方便模型和用户核对。参数形态变了，按现有约定提升工具版本；历史调用保留各自冻结的定义。
- 一轮里长时间等待后，模型心里的时间还停在轮次开始时。等待类结果是否附带结束时刻，看实现成本再定。

## 二、Bot 派出的 Agent：上下文模式

**现状。** Host 的 `botForThread`（[index.ts](../../packages/web/application-host/index.ts)）读的是沿派发链解析出来的 `bot_id`，所以 Bot 的所有后代都按 Bot 模式、`worker` 角色准备上下文（[thread-collaboration.ts](../../packages/web/application-host/lib/kernel/thread-collaboration.ts) 里准备子任务上下文的地方）。结果：

- 系统提示多出 "You are working for {Bot}" 和 Bot 的自定义指令。Bot 的人设和语气一路传到写代码的 Agent，以及它派出的验证 Agent。
- 用户给普通 Agent 改过的提示词和普通 Agent 记忆笔记都不生效：`personalizeAgentSystemPrompt` 遇到 Bot 模式直接返回，Bot 模式的目录里 prompts 和 memories 都是空的。
- 子任务可能继承 Bot 的记忆工具（`child_capabilities.rs` 里允许 `bot_schema`）。
- 内核把它当子任务（`child_task_for_thread` 存在，`main` 为假），主任务那句"推进用户目标、把握整体"的协作段不给它。

**归属。** Bot 用 Bot 记忆，它派出的 Agent 是普通主 Agent，用普通 Agent 的提示词和记忆。现在一个标志同时决定了两件事，需要拆开：

- **执行归属照旧沿链判断。** Bot 休眠时停掉它派出的工作、活动记录、闲置提醒、报告回送和唤醒，都继续算在 Bot 名下。这些在 Catalog 里，按执行祖先判断，不受影响。
- **上下文模式只看直接绑定。** 只有 Bot 自己的会话（单聊和群聊）用 Bot 模式。Rust 已有 `direct_bot`（[catalog_bot.rs](../../kernel/crates/varin-runtime/src/catalog_bot.rs)）表达这个区别。群聊 Thread 是否在同一张绑定表里，需要确认。

派出的 Agent 的系统提示：

- 与用户直接开的主 Agent 一致：个性化设置、普通记忆、主任务协作段都照常。
- 只补一句事实：这项工作由哪个 Bot 发起，最终回复会作为报告交回 Bot，用户可以打开这个会话参与。
- Bot 的自定义指令不往下传。
- 它再派出的预设子 Agent，是这个主 Agent 的普通子任务。

**过渡。** 已有子会话保存的上下文标着 Bot 模式，`render` 遇到模式与归属不一致会报错。老会话保留原来冻结的模式继续刷新和压缩，新派发的才用新模式。

**需要确认。** Bot 的记忆整理是否只从它自己的会话学习（包括回送的报告），不依赖后代是 Bot 模式。

## 三、派发：名单和任务事实

**可派对象不在上下文里。** 工具披露正常开启时，派发目录（预设、自定义 Agent、已配置的外部 harness）只能通过 `tool_describe` 查到。`dispatch` 的 `preset` 参数没有描述；预设里本来有给团队提示用的 `teamDescription`，但只在关闭披露时才以 JSON 注入（`child_capabilities.rs`）。

- **Bot。** Bot 派出的是主 Agent，名单应列出它能启动的对象：Varin 原生 Agent（按工作模式区分）和已配置的外部 harness，各附一句说明。现在 Bot 只能看到 `executor` 参数里一句 "a built-in alias such as codex"，`executors` 工具对 Bot 是延后披露的。
- **主 Agent。** 名单是可用的预设和自定义 Agent，沿用 `teamDescription`。
- 名单随派发目录快照冻结，和现在的目录身份一致。
- Bot 的派发目录和普通会话是同一份完整目录（[child-profiles.ts](../../packages/web/application-host/lib/kernel/child-profiles.ts) 不区分 Bot）。Bot 传 `preset: verifier` 加 `workFocus: code` 时校验会放行。名单里不列子任务预设就足以表达意图；派发校验要不要拒绝，取决于有没有真实理由。

**写好任务需要的事实。** 子 Agent 只看得到 task、附件和选定的背景，不带 `inheritContext` 时看不到派发方的对话。这一点现在只在 `inheritContext` 参数里有一句"省略为独立上下文"，应该放进 `dispatch` 的描述。

**报告怎么回来，按真实投递说。** Bot 名下的执行树里，报告以 Request 投递，会唤醒请求方；普通会话里以 Inform 投递，不会唤醒空闲的请求方（[catalog_bot_reports.rs](../../kernel/crates/varin-runtime/src/catalog_bot_reports.rs)）。`wait_child` 上一轮加的那句对两边都成立；主 Agent 是否需要知道"结束本轮后不会被报告唤醒"，跟着这个事实决定。

## 四、子 Agent 的处境

- 所有子任务都拿到面向用户的呈现段：`conversation_content`（行内交互语法）和 `communication`（鼓励主动使用交互和 HTML 作品）。但子任务的最终回复是给请求方读的报告。
- 不带预设派发时没有角色片段，系统提示里也没有"任务来自另一个 Agent、最终回复会交回、用户不一定在场"这些事实。
- 方向：子任务用一段处境事实代替两段常驻的呈现指引。交互语法仍可以通过 `render_ui` 的说明按需读取，用户进入子会话时也用得上。
- `research_peer` 片段以 "You are a research collaborator" 开头，和默认开头的身份冲突，改成描述它在协作里的角色。

## 五、工具描述

**写法偏实现视角。** 内置工具描述里 "original"、"exact"、"observation"、"fixed" 反复出现，讲的多是存储层面的保证。还有在解释 legacy 语义的，例如 `child_status`、`child_cancel` 的末句；但历史请求本来就保留冻结时的描述（`tool_disclosure.rs` 有注释说明），当前描述不必再解释旧语义。

- 顶层描述写：用途、结果什么时候回来、代价和边界。
- 分页、偏移、指针、续读这类细节，放进 `tool_describe` 的操作文档。`materials` 已经按操作披露，可以作为参照。
- 篇幅大的优先处理：`read_thread`、`send`、`webfetch`、`document_read`、`resource_read`、`matters`、`memory`。

**参数结构过大。** `follow_up` 对 Bot 是直接声明的，注册分支把机器指标、GPU、文件、产物等触发器全部展开。改成按操作披露，顶层只留操作和常用字段；`file_read` 同样检查。

**语言统一成英文。** 现在 `dispatch`（包括多数参数）、`threads`、`organization`、`agent_rename`、`tool_describe`、`tool_invoke`、`submit_code`、`update` 是中文，其余是英文，`dispatch` 一个工具内部也是混的。英文用户的会话里，模型可能因此用中文写任务名或 Agent 名。用户的语言由对话决定。预设的显示名属于界面文字，不在此列。

只改描述文字不提升工具版本（`wait_child` 的先例）。参数形态变了才提升。

## 六、直接声明与延后披露

**两边的代价。**

- **直接声明：** 每次请求都要带上完整定义。工具越多，模型也越容易挑错。
- **延后披露：**
  - 第一次用之前，要先调 `tool_describe` 查参数，多一次往返；
  - 经 `tool_invoke` 转一手，参数得不到服务商那边的结构校验。嵌套写错的情况现实中出现过，`tool_describe` 的描述里专门提醒了一句；
  - 模型也更少想到去用它。

**现状**（[tool_disclosure.rs](../../kernel/crates/varin-runtime/src/tool_disclosure.rs) 的 `direct_tools`）。问题不在藏得多，而在藏的是哪些：

- **通用模式藏了 `threads` 和 `read_thread`。** 压缩后找回原话、找"上次那个对话"，都得先知道能查（见第八节）。
- **编程模式只声明 `is_always_declared` 里的工具。** `document_read` 不在其中，读 PDF 或 Office 格式的规格要绕一圈。次要。
- **`follow_up` 在通用、编程、Bot 三种模式里都直接声明，** 是最大的单个工具。
- **Bot、科研、办公的取舍与各自用途相符。** Bot 藏着进程、脚本和浏览器，正合"重活交给 Agent"；外部 harness 名单的问题见第三节。

**方向。**

- 先按第五节给大工具瘦身，再放出少数几个。瘦身之后，多声明几个工具就不贵了。
- 放出的标准是：需要时得先知道它存在、否则不会想到去找的工具。目前是通用模式的 `read_thread` 和 `threads`；编程模式的 `document_read` 看瘦身后的体量再定。
- 其余保持现状。可用性仍由执行目录决定，这里只改直接声明的名单，不改权限。

## 七、系统提示各段

- **重复。** `communication` 和 Bot 段末尾都在讲表达方式；"读得到别的会话不等于获得授权"在 Bot 段、`read_thread`、`matters` 里各说一次。Bot 段末尾那段可以只保留工具描述里没有的内容；"regardless of the visible workbench" 是实现概念，模型并不知道什么是 workbench。
- **Bot 会话里的主任务协作段。** Bot 的直接会话也会收到内核那句 "Advance the user's goal…"，和 Bot 的角色描述重叠，Bot 会话里可以省略。Bot 派出的主 Agent 则应该拿到它（见第二节）。
- **呈现段只给面向用户的会话**（见第四节）。

## 八、压缩

`SUMMARIZER_INSTRUCTIONS`（[context_job.rs](../../kernel/crates/varin-runtime/src/context_job.rs)）写得不错。其中有一句"原始记录可以通过引用取回"，这会让摘要放心压缩细节。但它没说清一个事实：之后的模型只会去查它知道存在的东西。

- 系统自己跟踪的未完事项会自己回来：运行中的 Agent 会送回报告，`follow_up` 的登记由系统持有，未答的提问有状态。
- 只存在于对话文字里的未完事项则不会回来：答应用户的事、用户在等的结果、还没定的决定。摘要不再提到，就等于丢了。

方向：在默认指令里补一句这个事实，适用于所有会话，不单独针对 Bot。Bot 会话长期存在、反复压缩，受益最大。用户自定义的压缩指令（`agent_instructions`）不受影响。

找回原话靠 `read_thread` 读当前会话。它在 Bot 和科研模式里直接声明，在通用模式里是延后披露的（见第六节）。

## 本稿不涉及

- 浏览器、Office、桌面、设置类工具的描述：多数会话里延后披露，没有细看。
- 记忆召回在上下文里的呈现方式。
- 报告是否唤醒普通会话：这是产品行为，不是文字问题。

## 做完的样子

- 报告回送、日程触发、事件送达开启的轮次里，模型能读到送达时间；默认开启，关闭后所有输入都不带。
- `follow_up` 能用带时区的时间和相对时长注册，结果回显本地时间。
- Bot 派出的 Agent 的系统提示与用户直接开的主 Agent 一致，只多一句发起 Bot 的事实，不含 Bot 的自定义指令；Bot 休眠仍会停掉它；已有子会话能照常刷新和压缩。
- Bot 的 `dispatch` 能看到可启动的原生 Agent 和已配置的外部 harness；主 Agent 能看到可用的预设。
- 子任务的系统提示里没有常驻的呈现段，有处境事实。
- 工具描述统一为英文；重新导出工具定义后，Bot 直接声明的体量明显下降。
- 通用模式直接声明 `read_thread` 和 `threads`；`follow_up` 瘦身后仍在原来的模式里直接声明。
- 拿同一组真实请求，在常用的几个模型上对比改前改后的选择和产出，记录用了哪些模型、各自怎么做。这是定性检查，不设通过线。

## 文档

各项落地后写进对应的领域文档：时间和各模式直接声明的范围写进 [runtime.md](../runtime.md)，派发名单和子任务处境写进 [collaboration.md](../collaboration.md)，Bot 派出的 Agent 写进 [bot.md](../bot.md)。全部完成后删除本文件。
