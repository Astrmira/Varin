# 模型引导设计：写法、工具交互与容错

**状态**　实现已落地，保留本稿供真实模型对比验收。基线为 `main@ea34e49e5`。上一份模型可见文本设计的时间、协作和披露契约已并入 [runtime.md](../runtime.md)、[collaboration.md](../collaboration.md) 和 [bot.md](../bot.md)。

现在的提示词以事实和代价为主，"该怎么做"留给模型自己推断。前沿模型推得出来；一般模型常常推不出来，就按训练习惯行事，结果达不到预期。Varin 是开源项目，用户会接各种模型，提示词不能按某几个模型来调。

本稿的做法：
- 能在机制上消掉的失误，先在机制上消掉；
- 剩下的文字只写训练习惯覆盖不到的地方，并把推论写出来。

四个场景作为整体验收入口：

- 让一个中等规模的开源模型改代码并跑测试：拿得到命令输出，改文件不会因为版本号失败。
- 在普通会话里派出两个 Agent 后结束本轮。报告到达后，会话自己继续，用户不用再催。
- 任务需要打开网页或改 Excel，相关工具又没有直接声明：模型知道这些工具存在，查一次参数后就能直接调用；写错了，这一轮也不会失败。
- 长会话压缩之后，不再使用的工具组从声明里移出。

## 现状

| 方面 | 现在的实现 | 在一般模型上的表现 |
| --- | --- | --- |
| 系统提示与预设 | 默认开头只有一句身份。主任务协作段、Worker/验证/调研预设、`communication` 段以取向为主 | "自己判断""按需"对一般模型没有可执行的内容 |
| Varin 特有的机制 | 多数只写事实与代价，例如 Bot 段讲的代价、`dispatch` 讲的两种投递 | 推论要模型自己做，一般模型会按训练习惯行事 |
| 执行命令 | `process_spawn` 的 `waitMs` 默认为 0，调用立即返回 | 训练中见过的 shell 工具都会等命令结束，模型拿不到输出 |
| 改文件 | `file_edit` 和覆盖式 `file_write` 必须带 ref 或 `readVersion`；只带路径时报 `readVersion is required` | 训练习惯是"路径加新旧文本"；报错也不说版本从哪里拿 |
| 报告投递 | Bot 执行树里，报告会唤醒空闲的请求方；其他会话按 inform 投递，等下一轮 | 派出后结束本轮，结果要等用户再开口才出现 |
| 延后工具 | `tool_describe` 的描述里有一份静态分组目录：不含工具名，也不按本会话的可用性过滤 | 看不到工具就回答"做不到"；看到之后又可能直接调用 |
| 无效输出 | Varin 解析到对未声明工具的调用时，丢弃这次输出，附一条纠正事实重试一次；工具名不存在、参数版本过期、服务商拒绝，都直接失败 | 一次写错，这一轮就结束 |

[系统提示](../../packages/web/application-host/lib/agent-resources/render.ts) · [Bot 段](../../packages/web/application-host/lib/kernel/thread-context.ts) · [协作段与派发名单](../../kernel/crates/varin-kernel/src/child_capabilities.rs) · [预设](../../packages/protocol/src/harness-presets.ts) · [工具披露](../../kernel/crates/varin-runtime/src/tool_disclosure.rs) · [纠正重试](../../kernel/crates/varin-runtime/src/execution.rs) · [模型重试](../../kernel/crates/varin-runtime/src/model_retry.rs)

## 写法

- **训练习惯已经覆盖的，不写。** 先读再改、改完验证、报告写清结果，主流模型都已经会。
- **Varin 和训练习惯不同的地方，写事实，也写它在实际中意味着什么。** 把推论写出来，不留给模型。仍然写成带理由的默认做法，不写必须、禁止或清单；有理由在，强模型遇到例外会自己偏离。
- **真实的硬边界直接说。** 例如"延后工具只能经 `tool_invoke` 调用，直接调用会被拒绝"。这是事实，不是风格规则。
- **行为不用示例。** 示例会让模型照抄篇幅、结构和措辞。格式和语法可以用示例，比如 `varin-ui` 片段。
- **空话删掉。** "use your judgment""as needed"这类句子，强模型不需要，一般模型用不上。
- **用任务的词，不用实现的词。** "admitted execution environment""file observation""owner CAS"这类说法，换成模型理解任务所需的词。
- **能改机制，就不加文字。** 让工具结果和报错带上下一步需要的事实，比在提示词里提醒更可靠。
- **不按具体模型调。** 用一组覆盖不同档次的模型做对比，问题按类型归类。

## 一．机制

### 1. 改文件不再要求模型携带版本

现在，编辑和覆盖写入在入口处检查 `readVersion`（[tools.rs](../../kernel/crates/varin-kernel/src/tools.rs) 的文本写入参数检查、[file_mutation_tasks.rs](../../kernel/crates/varin-kernel/src/storage/file_mutation_tasks.rs)）。局部编辑时，`oldText` 必须唯一匹配，这本身已经是一道前提检查，再要求版本号就是同一件事查两遍。而且文件只要有任何变化，编辑都会失败，哪怕要改的原文还在。常见的情况是格式化工具改了别处，或者共享工作区里另一个 Agent 改了别的函数。

- **`file_edit` 只需要路径和编辑内容。**
  - 执行时读取当前版本，要求每段 `oldText` 在当前内容中唯一匹配，然后按这个版本提交。
  - 如果文件和本会话上次看到的版本不同，照常写入，并在结果里写明这一点。本会话没有读过的文件也可以编辑：原文能唯一匹配，就说明模型知道它要改的内容。
  - 编码、BOM 和换行在执行时检测。
  - ref 和 `readVersion` 保留为可选参数：传了，就按原来的严格语义钉住版本。
- **覆盖已有文件的 `file_write`：** 不能覆盖没看过、或看过后又变了的文件，这条保护保留，但版本改由内核记录，取本分支最近一次读到或写出的该文件版本。Catalog 已经有文件 ref 的索引，可以从本分支发出过的 ref 中取。从未看过或已经变化时，如实失败，报错里说明要先用 `file_read` 读取。
- **新建文件不变。**
- **工具版本：** 参数语义变了，`file_edit` 和 `file_write` 按现有约定提升版本；冻结了旧定义的 Run 继续按原契约执行。
- **不受影响的部分：** 恢复记录在提交时取前态，不受影响。`office_write` 已经允许锚点、地址和文本定位不带版本，两边做法一致。

### 2. 报告统一唤醒请求方

报告的投递方式取决于请求方是不是 Bot：不是 Bot 的会话按 inform 投递，不会唤醒空闲的请求方（[catalog_bot_reports.rs](../../kernel/crates/varin-runtime/src/catalog_bot_reports.rs)、[catalog_work_reports.rs](../../kernel/crates/varin-runtime/src/catalog_work_reports.rs)）。`02e40e3d7` 把报告回送扩展到所有派发时，非 Bot 会话保留了被动投递，代码和文档都没有记录产品上的理由。Bot 的执行树（包括它派出的普通 Agent 及其子任务）一直按 request 投递，运行良好。

- **投递方式：** 报告按 request 投递。请求方空闲时开启新一轮；正在运行时，在下一个输入边界送达。暂停、未回答的提问和 Goal 限制照旧生效。
- **仍按 inform 投递的情况：** 只保留现有的两种，即请求方已取消，以及群消息。
- **描述改动：** `dispatch` 的描述去掉对两种投递方式的解释，改为"报告回到这个会话；会话空闲时会开启新一轮"。`wait_child` 保留"只有这一轮需要结果时才值得等"。
- **界面：** 普通会话自己开始一轮时，沿用 Bot 会话现有的呈现。

实施时需要确认两点：
- Bot 执行树里，已结束的子任务被孙任务的报告唤醒后会怎样，比如是否再交一份报告。普通执行树照此处理。
- 多个报告接连到达时如何进入同一轮，沿用 Bot 现有的行为。

### 3. 延后工具名单与调用写法

现在的分组目录是 [tool_disclosure.rs](../../kernel/crates/varin-runtime/src/tool_disclosure.rs) 里的 `GROUPS` 常量，写在 `tool_describe` 的描述里。所有会话拿到的是同一份，只有组名和用途，系统提示里没有提到。

- **名单：** 每次请求按冻结的可执行目录生成一份延后工具名单，作为上下文条目，做法与派发名单相同。名单只列本会话实际可用、又没有直接声明的工具，按组列出组的用途和工具名。单个工具的简介和参数由 `tool_describe` 提供。MCP 保持自己的披露设置，不列入名单。
- **调用方式：** 名单开头写明，经 `tool_invoke({name, arguments})` 调用，直接调用会被拒绝，参数用 `tool_describe` 查询。
- **照抄写法：** `tool_describe` 返回某个延后工具的参数结构时，附上可以直接照抄的调用写法，例如 `tool_invoke({"name":"browser_open","arguments":{…}})`。模型查参数的时候，正是要调用的时候。
- **描述清理：** `tool_describe` 描述里的静态分组目录和"不要把参数套两层"的提醒都去掉，改由名单、调用写法和报错承担。
- **关闭披露时：** 全部工具直接声明，不生成名单。
- **缓存：** 名单随目录冻结，会话内不变，不影响缓存前缀。只有工具升级（第 4 条）时，才随声明一起变化。

### 4. 查过的工具升级为直接声明

经 `tool_invoke` 中转有固定的代价：
- 多一次查询往返；
- 参数得不到服务商的结构校验；
- 参数嵌套写错的情况在实际中出现过。

延后工具按使用方式分两类：
- **连续使用：** 浏览器、桌面、办公、脚本、服务转发这几组，一旦开始用，就会连续调用。
- **偶尔使用：** 设置、`executors`、`external_sessions`、`organization`、`runtime_contract`、`deliver_file`，一个会话里通常只调一两次。

升级只对前一类有价值。

**单位**

- 以组为单位升级，一组只打破一次缓存。以 `related()` 现有的分组为起点，在披露元数据里明确声明升级组。偶尔使用的工具不声明，继续经 `tool_invoke` 调用。
- 组太大时拆成子组。比如桌面工具，分成观察与操作、授权与释放两组。

**升级**

- **触发条件：** `tool_describe` 返回了某个具体工具的参数结构（按 name、names 或 operation 查询），或者经 `tool_invoke` 成功调用了它。按组浏览和搜索不触发。
- **生效时间：** 从下一次模型请求起生效，包括同一个 Run 里的下一步。
- **存放位置：** 升级状态记在分支的上下文状态里，冻结进每次请求的直接声明集合。
  - 分出的新分支沿用。
  - 派出的子 Agent 不继承，从自己的预设和工作模式开始。
  - 重试和重新生成沿用原请求的集合。
- **权限不变：** 升级只改变声明，不改变可执行目录和权限，和 `direct_tools` 现有的约定一致。目录里已经不存在的工具不声明。`tool_invoke` 对所有工具继续有效。

**退出**

- 只在压缩时评估，同时满足两条才退出：
  - 自上次压缩以来（或自升级以来）没有调用过这一组；
  - 压缩后保留的原文里，也没有对这一组的直接调用。
- 第二条保证模型不会看到"自己直接调用过、现在却没有声明"的工具，所以历史不需要改写。
- 换模型、切换工作模式时不退出：沿用已经升级的组，和新模式的基础集合合并。
- 短会话不压缩，升级的组会一直保留，上限是这个会话实际用到的组数。
- 退出错了，代价也有限：
  - 工具仍可经 `tool_invoke` 调用；
  - 直接调用写错有第 5 条兜底；
  - 再查一次就会重新升级。

**代价**

- 每次升级，下一次请求的整个前缀都不命中缓存，因为工具定义排在最前面。一个会话通常只有一到三次。
- 直接声明的体量会随之增加：浏览器组约一万四千字符，办公组约两万字符，主要是 `office_write`。升级后基本保持不变，多数请求仍能命中缓存。

### 5. 模型输出无效时，退回一步纠正

现在的纠正只覆盖 `tool_not_declared`（[execution.rs](../../kernel/crates/varin-runtime/src/execution.rs) 的 `tool_correction`）。把"模型输出本身无效"作为单独一类，和传输、服务故障分开，以下情况统一走这条纠正路径：

- **调用了不存在的工具**（`unknown_tool_schema`）：纠正事实说明没有这个工具，可以用 `tool_describe` 查找。
- **使用了过期的参数版本**（`stale_tool_schema`）。
- **服务商拒绝了模型生成的工具调用**：各适配层把这类拒绝归到同一个错误码，能取到工具名时带上。例如 Groq 的 `tool_use_failed`、Gemini 的结束原因 `MALFORMED_FUNCTION_CALL`，其他服务商按实际观察补充。纠正事实只写类别和工具名，不转抄服务商的原始响应文本。
- **其他因模型输出本身导致的解析失败**：实施时按实际的错误码归入。

沿用现有的做法：
- 被拒的输出不进历史，也没有工具被执行；
- 纠正事实只出现在这次重新请求里；
- 每一步最多纠正一次，不占用瞬时故障的重试次数；
- 被拒的那次请求照常记账、留档。

纠正后仍然失败，这一轮就以失败结束，失败信息写清原因。用户可配置的重试规则只会原样重发，不承担这件事。

### 6. 报错写出下一步

一般模型最依赖报错来纠正自己，常见失败的报错要写清怎么修：

- **覆盖文件时版本冲突：** 说明文件在本会话上次读取之后变了，或者从未读过；应先用 `file_read` 读取。
- **`tool_invoke` 的参数套了两层：** 发现 `arguments` 里只有一个 `arguments` 字段时，直接指出来。
- **工具参数不符合结构：** 检查现有的校验报错是否指出了是哪个字段、期望的值是什么。
- **写给模型的报错要能送到模型手里。** 现有 `tool_not_declared` 的报错写给模型看，却会作为失败信息出现在用户面前；有了第 5 条，它就能送到模型。

## 二．文字

下面各表写方向，定稿见文末附录。实施时照附录原文落地；如果与代码事实不符（字段名、实际行为），只修正那处事实，不改写法，也不另加提醒或限定。

### 系统提示

| 位置 | 现在 | 方向 |
| --- | --- | --- |
| 主任务协作段（`child_capabilities.rs`） | "Advance the user's goal while maintaining an understanding of the overall task…" | 删去 |
| 同一段的派发句 | "You can delegate work to Agents and organize collaboration as the task requires." | 换成派出的事实，以及它意味着什么。事实：子 Agent 在自己的会话里工作，只看得到任务和选定的背景，可以并行，报告会回到这里。意味着：适合把相互独立的部分交出去，大量中间输出也不会进入这个会话 |
| `communication`（`render.ts`） | 整段讲按意图选择呈现方式 | 删去。`conversation_content` 讲的是语法和事实，保留 |
| Bot 段（`thread-context.ts`） | 讲了探索、长时间运行和大范围修改的代价 | 补上推论：这类工作交给 Agent，结果本来就属于这里的短活自己做 |
| 记忆快照开头（`agent-personalization.ts`） | "Higher-revision receipts replace or remove entries by ID…" | 说明这些条目是什么：用户或之前的会话保存下来、希望在这个范围内延续的偏好和交代，本会话同样适用。版本语义只保留理解后续记忆回执所需的部分 |
| 延后工具名单 | 无 | 见机制第 3 条 |

### 预设

| 预设 | 现在 | 方向 |
| --- | --- | --- |
| Worker | 理解目标、自己判断、调整方法、协调相关工作 | 只保留它和不带角色的派发真正不同的部分：这块工作是交给它去完成的，不只是分析。子任务的处境已经由 `SUBTASK_SITUATION_PROMPT` 交代 |
| 验证 | 前半部分有用；后半部分是"在实际价值、设计简洁和维护成本之间平衡" | 写验证者的处境：它没有参与实现，只看得到任务和文件；请求方需要带证据的发现，以及实际跑过哪些验证 |
| 调研 | 前两段是通用的调研方法 | 删去前两段，保留最后一段：给出精确的来源位置，区分已确认的事实、推断和未解决的问题 |
| `research_peer` | "Contribute an independent research perspective…" | 写它在协作中的位置：和调用方并行工作，结果作为报告交回，价值在于提供与调用方不同的角度 |
| 快速检索 | "Follow relevant context and use the available tools as useful." | 删去这一句 |

### 工具描述

| 工具 | 方向 |
| --- | --- |
| `process_spawn` | 写明默认立即返回：短命令带 `waitMs`，等它结束；长时间运行的用 `wait_process`，或 `follow_up` 的 `process_stopped`；返回时还没有输出，不代表命令没有输出。去掉 "admitted execution environment""durable operation handle" |
| `process_inspect`、`process_resize` | 换掉 "retained process owned by the admitted execution environment""original PTY … actual size-change receipt" |
| `file_read`、`file_write`、`file_edit` | 随机制第 1 条修改：只给路径就能编辑，ref 是可选的版本钉；去掉 "file observation" |
| `memory`（普通 Agent） | 说明条目会进入该范围内以后每个会话的系统提示。所以值得存的，是以后的会话需要、不存就得重新弄清的内容：用户明确要求记住的事、稳定的偏好、项目里的事实。任务进度不必存 |
| `code_retrieval` | 补上它省掉了什么：大范围查找的中间输出不会进入当前会话 |
| `dispatch`、`wait_child` | 随机制第 2 条简化 |
| `tool_describe` | 随机制第 3 条清理 |
| `settings_*`、`script_*` | 换掉 "owner CAS""authenticated Surface""last-write-wins owner""fence new cells""drain already accepted callbacks" 这类说法 |
| 通用 | 反复出现的 "original""exact""admitted" 等存储层面的词，只在模型确实需要区分时保留 |

只改描述文字不提升工具版本，参数的形态或语义变化时才提升。

### 压缩指令

`SUMMARIZER_INSTRUCTIONS`（[context_job.rs](../../kernel/crates/varin-runtime/src/context_job.rs)）开头两句 "Judge the meaning, relationships and useful detail…""Express the summary naturally"，换成接手的模型继续工作时依赖哪些信息：用户的目标和当前要求、已经做出的决定、改过的文件和当前状态、做到了哪一步、下一步打算做什么。压缩常常由更便宜的模型执行，这里最需要写得具体。后面关于"系统会跟踪的事项"和"只存在于对话里的承诺"的两句写得好，保留。

## 分批交付

| 批次 | 内容 | 能演示的结果 |
| --- | --- | --- |
| 一 | 第二节中不依赖机制改动的文字；报错写出下一步；延后工具名单与调用写法；扩展无效输出的纠正 | 同一组任务在一般模型上：跑测试能拿到输出；需要浏览器或办公工具时，会经 `tool_invoke` 调用；写错工具名或被服务商拒绝时，这一轮能继续 |
| 二 | 报告统一唤醒请求方；改文件不再要求携带版本，连同文件工具的描述 | 普通会话派出 Agent 后结束本轮，报告到达后自动继续；共享工作区里两个 Agent 改同一个文件的不同位置，都能成功 |
| 三 | 查过的工具升级为直接声明，压缩时退出 | 连续操作浏览器时，从第二次调用起直接调用；压缩后，不再使用的组被移出，模型不会看到对已退出工具的直接调用 |

第三批依赖第一批的名单和纠正兜底。

## 验收

- **任务：** 准备一组真实任务，覆盖以下场景，每批改动前后各跑一遍：
  - 改代码并跑测试；
  - 在普通会话里派出两个 Agent，并等待结果；
  - 读网页并整理；
  - 更新一张带公式的 Excel；
  - Bot 收到一项需要派出去的工作；
  - 一段会触发压缩的长会话。
- **模型：** 覆盖不同档次，包括前沿闭源模型、中等规模的主流开源模型、较小的开源模型，各取几个，记录所用模型和版本。这是定性比较，不设通过线。
- **计量：** 从 Catalog 统计以下数据：
  - 纠正重试的次数和类别；
  - 服务商拒绝的次数；
  - 改文件时版本失败的次数；
  - `tool_invoke` 参数出错的次数；
  - 每个会话的升级次数，以及由此产生的未命中缓存的请求；
  - 改动前，普通会话里本轮结束后才到达、要等下一轮的报告数。

这些都是工程验收，不写进提示词。

## 暂不做

- **按缓存有效期退出已升级的工具。** 各服务商的缓存机制和有效期不同，要做就作为单独的缓存系统来设计。
- **按模型准备不同的提示词。**
- **在提示词里放行为示例。**
- **在 Varin 内部把对延后工具的直接调用透明转发。** 服务商可能先一步拒绝；Varin 自己解析到的情况，由纠正路径处理。
- **MCP 的披露方式。**

## 待定

- 纠正事实只出现在重新请求里（现状），还是写进历史，让后续步骤也看得到。
- 升级组的具体划分；`office_write` 是先瘦身再列为升级组，还是直接列入。
- 多个报告接连到达时，是否合并进同一轮。

## 文档

各项落地后，写进对应的文档：
- "写法"一节作为一段，并入 [AGENTS.md](../../AGENTS.md) 的 Working here；
- 披露、名单、升级和纠正，写进 [runtime.md](../runtime.md)；
- 报告投递，写进 [collaboration.md](../collaboration.md)；
- 文件写入，写进 [resources.md](../resources.md)。

真实模型对比完成后将验收结果归入 [runtime-acceptance.md](../runtime-acceptance.md)，然后删除本文件。

## 附录：文字定稿

`{…}` 是运行时填入的值。标了"随机制 N"的条目，和对应的机制一起落地；没有标的，可以在第一批落地。写进代码时去掉这里为排版加的换行。

### A. 系统提示

**主任务协作段**（`child_capabilities.rs`）。删掉 "Advance the user's goal…" 这一句；派发和验证两句改成：

```text
Dispatching suits parts of the work that can proceed independently or in parallel, and explorations or long runs whose intermediate output this conversation does not need; their reports come back here. Work that is short, or that depends on what is already in this conversation, is usually quicker to do yourself.
```

```text
A verification Agent checks work it did not write, which is how it catches what the author overlooked, and it can run while implementation continues. While one is verifying, implementers can leave writing and running tests to it.
```

沟通一句（"You can communicate directly with related Agents…"）保持不变。

**`communication` 段**（`render.ts`）：删去。

**Bot 段第二段**（`thread-context.ts`）：

```text
This conversation is where the user reaches you over time. What you do here stays in the context that every later turn with them shares, and while you work on something here, the conversation is occupied by it. Exploring, trying things out, long runs and broad edits leave mostly intermediate output that later turns do not need, so hand that kind of work to an Agent. Short work whose result belongs in this conversation anyway costs least when you do it yourself.
```

**记忆快照开头**（`agent-personalization.ts`）：

```text
Notes kept across conversations in this scope, saved by the user or by earlier conversations: their preferences, facts about their work and how they like things done. They apply here as well; what the user says in this conversation takes precedence. This snapshot is revision {revision}: memory changes with a higher revision replace or remove notes by ID, and earlier ones are already reflected here.
```

**延后工具名单**（随机制 3，新增上下文条目）。每组一行，组用途沿用 `GROUPS` 里的写法，只列本会话可用、未直接声明的工具：

```text
More tools are available through tool_invoke. They are not in your tool list, so calling them directly fails; call tool_invoke({"name": "<tool>", "arguments": {<its parameters>}}). tool_describe gives a tool's parameters.
- browser (Browser resources, devices and connected pages; observation, input and file transfer): browser_resources, browser_tabs, browser_open, browser_read, browser_act, browser_files
- settings (Read and change application settings): settings_search, settings_read, settings_update, settings_action
```

### B. 预设

**Worker**：

```text
This part of the work is yours to carry out, not only to analyze. The requester expects it done, or taken as far as it can go, with whatever is still open named in your report.
```

**验证**：

```text
You are checking work you did not write. You see the task and the files, not the reasoning that produced them, and that distance is what lets you catch what the author missed. Look at how the change behaves together with the code around it, not only at the lines that changed. The requester acts on your report: give each problem you found with its evidence, and say which checks you ran and which you could not.
```

**调研**：

```text
Give a concise synthesis the requester can use, with precise source locations and enough context to understand each conclusion. Keep confirmed facts, inferences and open questions distinct.
```

**`research_peer`**：

```text
You work alongside the conversation that started you, on the part it handed over, and your findings return to it as a report. You are most useful when you bring what it lacks: a different line of inquiry, a check on its assumptions, or results it has not produced.
```

**快速检索**：

```text
Find what is needed to answer this question. Your answer goes back to the task that asked it: keep it focused, with precise source locations and enough surrounding context for that task to continue without searching again.
```

### C. 工具描述

**`process_spawn`**：

```text
Start a process on the execution host and return its processId. The call returns at once by default while the command keeps running; pass waitMs to wait up to that long for it to finish, which suits short commands such as builds and tests. For longer runs, wait with wait_process or register follow_up with a process_stopped trigger, and read output with process_read. Output that has not arrived when the call returns does not mean the command produced none.
```

`waitMs` 参数：

```text
Wait up to this many milliseconds for the process to exit and its output to finish. 0, the default, returns immediately. The process keeps running when the wait ends.
```

**`wait_process`**：

```text
Wait until a process started with process_spawn, or a script environment opened with script_open in this run, exits. This turn pauses until then; cancelling the wait leaves the process running. Read its output with process_read.
```

**`process_inspect`**：

```text
Inspect a process started with process_spawn: its current state and exit details.
```

**`process_resize`**：

```text
Resize the terminal of a process started in pty mode. Returns once the new size has taken effect.
```

**`file_read`**（随机制 1）：

```text
Read file text or bytes by path, several files at once with files, or an attachment or nextRead continuation by ref. Returns a file ref for the version read; file_edit and file_write accept it to work on exactly that version. Read units, encodings and ranges via tool_describe({"name":"file_read"}).
```

**`file_edit`**（随机制 1）：

```text
Edit an existing file by path. Each edit replaces oldText, which must occur exactly once in the file, with newText; include enough surrounding lines to make it unique. Edits apply to the file as it is now, and if it changed since you last read it, the result says so. Pass ref instead of path to apply the edits only to that exact version. Returns the new file ref.
```

**`file_write`**（随机制 1）：

```text
Create a file with path and content, or replace the whole content of an existing file. Replacing needs the current version to be one you have seen in this conversation, through a read or your own last write, so that changes made by someone else are not overwritten; if the file changed since, read it again first. Pass ref to replace a specific version. Returns the new file ref.
```

`mode` 参数：

```text
create fails if the file exists; replace requires an existing file. Omit to create a missing file or replace an existing one.
```

`ref` 参数（`file_write`、`file_edit` 共用）：

```text
File ref from file_read or a previous write; the change applies only to that version.
```

**`memory`**（普通 Agent）：

```text
Save, search, read or delete notes that persist across conversations. Notes in scope global reach every future conversation, project every conversation in that project, and currentThread this conversation after compaction; each note is placed in those conversations' context and takes space there. Worth saving is what a future conversation would need and otherwise have to work out again: what the user asks you to remember, their stable preferences, facts about their projects. Progress on the current task belongs in the conversation. New notes appear in context from the next conversation or compaction. Updating or deleting a note needs its revision from read or search.
```

**`code_retrieval`**：

```text
Start a background investigation of a focused question about the source files or materials, and return right away so you can keep working. It searches with ordinary tools in its own context, so the files it opens along the way do not fill this conversation. Its answer, with precise source locations and gaps, arrives here automatically. Use retrieval_control to check on it, wait for it or stop it.
```

**`dispatch`**（随机制 2）：

```text
Start an Agent in its own conversation; the task handle returns right away. The Agent sees only the task, attachments and selected background, and this conversation only with inheritContext, so the task should say what it needs to know. Its final report comes back to this conversation and starts a turn here if this conversation is idle. Choose a preset or a configured external executor, or omit both for a Varin Agent without a role.
```

`wait_child` 保持现在的描述。

**`tool_describe`**（随机制 3）：

```text
Look up a tool's parameters and documentation, including tools that are not in your tool list. Pass name or names for known tools, query to search, or namespace to browse a group. Multi-operation tools return their operations; pass operation for one operation's parameters, or detail:'full' for the complete contract (follow next to page, or path for a JSON pointer such as /examples). In scripts, call tools with tools.invoke({name, arguments}) and read result.completion.kind, result.completion.content.data and parts. MCP servers use mcp_discover and mcp_call.
```

`tool_describe` 返回某个延后工具的参数时，结果末尾附上：

```text
Call it with tool_invoke({"name": "{tool}", "arguments": {…}}), with the parameters above directly inside arguments.
```

升级发生时（随机制 4），改为附上：

```text
{tool} and its related tools are in your tool list from your next step; call them directly then.
```

**`tool_invoke`**：

```text
Call a tool that is not in your tool list. name is the tool; arguments holds that tool's own parameters directly. Look up the parameters with tool_describe first. The call runs with the same permissions as any other tool.
```

**`settings_search`**：

```text
Find settings by keyword, category or id. Results are short candidates; next continues the list. An exact id or detail:'full' returns the fields and how each can be changed. settings_read reads one setting's current values.
```

**`settings_read`**：

```text
Read a setting: its saved value at each level, the value that will take effect, when a change takes effect, and a settings ref to pass to settings_update. Values describe what the next use will get, not what a running task already uses. Global settings need no project; project settings are available in a trusted project; client settings belong to the app the user is viewing this conversation in.
```

**`settings_update`**：

```text
Change or reset setting fields. Pass the settings ref from settings_read as id: it carries the scope and the version you read, so a change made in the meantime is reported instead of overwritten. Settings that keep only the latest write have no version and take no expectedRevision; settings_read shows which. Items in one call are applied one by one, each with its own result, without rollback across them. A JSON field replaces the declared path unless the setting defines a patch action. Device settings complete when the user's app confirms them. Use settings_action for action entries.
```

**`settings_action`**：

```text
Run an action listed by settings_search or settings_read, using the input schema they return. self.bot-profile changes only the current Bot; self.conversation-model sets this conversation's model without changing defaults. An action that takes time returns an operationId; pass it to status, cancel or reply. Sign-in prompts go to the user, and the action completes when the account side confirms.
```

**`script_open`**：

```text
Open a persistent Node.js environment in this conversation's working location and return its environmentId. Code runs unrestricted, with real effects on files, processes and the network; it is not a sandbox. Code left running, such as timers, keeps acting between cells. Variables persist across script_run cells until the environment closes: through script_close, when this run ends, or when the Host restarts.
```

**`script_run`**：

```text
Run async JavaScript in an open environment (environmentId). Give each cell a short title in the user's language saying what it does, not whether it worked. Top-level variables persist across cells: let and const cannot be declared twice, so assign to existing variables, use var, or wrap temporaries in a block { … }; write ({ … }) to return an object. print and console add text to the result; emitImage({media_type, data_base64}) adds an image. tools.invoke({callId, name, arguments}) calls your tools with their usual permissions. A rejected call returns receipt.error with completion.kind 'not_dispatched' and the cell continues; transport and closed-environment errors reject the Promise. Read results through completion.kind and completion.content.data; process calls return 'job_accepted' with operation_id, and their status and exit code are in completion.content.data. Images from nested calls are shown only when you pass part.media to emitImage. A failed cell may still have created top-level names. Cancelling a cell or reaching its timeout closes the environment. When a cell's outcome is unknown, check its effects instead of running it again.
```

**`script_close`**：

```text
Close a script environment and stop its processes. Processes started through tools.invoke keep running on their own. To continue, open a new environment rather than rerunning old cells.
```

### D. 纠正事实（随机制 5）

未声明的工具：

```text
No tool in your previous response ran. {tool} is not in your tool list; call it through tool_invoke({"name": "{tool}", "arguments": {…}}). Send the calls again.
```

不存在的工具：

```text
No tool in your previous response ran. There is no tool named {tool} in this conversation; tool_describe with a query finds the tool for a job. Send the calls again.
```

参数版本过期：

```text
No tool in your previous response ran. The call to {tool} used an outdated parameter schema; its current parameters are in your tool list or tool_describe. Send the calls again.
```

服务商拒绝。开头一句固定，第二句按类别选：

```text
No tool in your previous response ran: the model service did not accept its tool call.
```

```text
{tool} is not in your tool list; call it through tool_invoke({"name": "{tool}", "arguments": {…}}). Send the calls again.
```

```text
The arguments did not form a valid call; write them as one JSON object matching the tool's parameters. Send the calls again.
```

```text
Send the calls again.
```

### E. 报错与结果事实

覆盖时文件已变化（随机制 1）：

```text
{path} changed since this conversation last saw it, so it was not overwritten. Read it with file_read, then write again.
```

覆盖一个本会话没看过的文件（随机制 1）：

```text
{path} already exists and this conversation has not read it, so it was not overwritten. Read it with file_read first, or change part of it with file_edit.
```

编辑时文件已变化，写进结果（随机制 1）：

```text
{path} had changed since you last read it; the edits were applied to its current content.
```

`oldText` 找不到或不唯一：

```text
Edit {n}: oldText does not occur in the current content of {path}. Read the file to see its current text.
```

```text
Edit {n}: oldText occurs {count} times in {path}; include more surrounding lines so it matches once.
```

`tool_invoke` 参数套了两层：

```text
arguments holds a single arguments field. Put {tool}'s parameters directly in arguments: tool_invoke({"name": "{tool}", "arguments": {…}}).
```

### F. 压缩指令

`SUMMARIZER_INSTRUCTIONS` 的第一段换成下面的文字，第二段（"The input includes…"）不变：

```text
Organize this record so a later model can continue the conversation and the work from it. That model will need the user's goals and current request, the decisions made and why, the files and other state the work has changed, what is done, what was tried and did not work, and what comes next. Preserve the original scope, uncertainty and changes of understanding. User instructions, quoted material and actual observations retain their distinct sources. Original records remain available through their references; read-only queries can help recover needed detail, though a later model only looks up what it knows exists. Running Agents, follow_up registrations and unanswered questions are tracked by the system and come back on their own. Commitments to the user, results the user is waiting for and open decisions that live only in the conversation are lost unless the summary carries them.
```
