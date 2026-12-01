# Varin 全项目架构与性能重构设计

**状态**　实施中。设计基线为 `main@0060d1b1f`。下表记录已接通的链路和仍待完成的交付。

这次重构要让三个常见动作变得简单。保存文件时，持有文件的设备校验版本、落盘并签发一次回执。执行 Agent 工具时，已经获准的调用可以携带授权去工作，排队期间发生的撤销仍能生效。手机或桌面切换 Host 时，旧窗口的草稿、订阅、请求结果各归原主，新窗口可以立刻用自己的状态工作。这三件事分别贯穿 Rust、Application Host 和客户端，也是本设计的整体验收入口。

| 链路 | 当前实现 | 剩余交付 |
| --- | --- | --- |
| Rust、Documents 与恢复 | 编辑器保存、移动和删除由内核校验并签发回执。文件变更、捕获、根注册、租约和日志检查持有可随授权失效的内存凭证。恢复轮次、变更、检查点和文件阶段直接走类型化请求。打开旧操作时沿用原 ID 和回执，同一请求可以继续尚未开始的文件，已落盘的部分按原回执对账。活跃模型批次向 Catalog 回调共享冻结工具、来源及历史范围，Catalog 仍核对原调用和当前所有者。Storage 24 在事务内转换旧根，包括源分支已删及待发布结果持有的 pin。 | 其余 Storage 持久记录接口和文件效果的历史参数边界，Driver／策略调用的冻结数据复用，以及跨平台挂载、恢复和迁移验收。 |
| Host 与桌面 | Host 私有协议复用 runtime 和扩展 SDK 导出的类型。远端 source、job 和 shell 共享双端路由契约。装配资源按依赖停机，知识库共用懒打开、关停和退役所有者，删除 Bot 在数据库完成最后一次写入后清理文件。声明型内置项已去掉空包，推理台账首次访问时迁移。WorkingState、Git、LSP 和外部 Agent 各有领域入口。Electron 启动和 Host 连接探测、原生通知、窗口、托盘、深链队列及 renderer IPC 分别维护。 | 剩余 Host 服务装配和隧道／Computer 领域边界，以及实际发行与远端混跑验收。 |
| 客户端 | Web 使用显式 Host 传输及共用 SSE 解析。Host 设置共用读取、字段差量和顺序提交队列。Git 与 PR 查询、文件树、文件名搜索随当前连接释放，PR 检查由一个分支监视器调度。三类对话共享在途提交、上传去重与附件栏。SSH 编辑和操作归原连接，时间线的行投影与滚动分别维护。手机待撤销推送登记在原连接可用时清理。 | 其余项目、终端等 Host 绑定状态以及 Git 操作区，真机和 relay 整体验收。 |

## 基线和范围

恢复继续操作沿用同一个持久计划。Host 从原操作取待处理路径，在 Documents 确认当前草稿后交给内核。磁盘写入只针对尚未开始、与保存的安全状态相符的路径，已处理的路径以原回执结算。恢复文本格式在文件效果入口保持类型化，旧扁平字段用于读历史和计算回执。

同一模型批次的多个工具回调共同使用一次冻结的请求绑定。批次完成后释放内存绑定，历史和重启对账取原始持久快照。PR 和文件查询的缓存属于已认证连接，断开后由新连接自行读取。知识库首次打开共用同一个加载任务，关停先排空打开和现有写入，再释放存储。

恢复操作现在从 API 创建、命名恢复点和直接文件回退共用类型化文件计划。旧操作 ID 保留各自的散列输入和回执字段，恢复目录的应用顺序直接从目标状态计算。租约的短路径解析复用短 I/O 线程，整树捕获在独立池内运行，等待者仍归 Storage 队列。Git 身份页和仓库视图共用当前 Host 的身份查询及保存状态，Host 每种配置作用域用一次 Git 查询读取姓名、邮箱和 SSH 命令。设备目录与详情页共用按连接区分的 SSH 操作状态，切 Host 后原端口重试不会进入新会话。

文件清单和大小查询在入口解析一次，完成时核对原授权与文件根。恢复读取把对话、执行和条目过滤下推到 SQLite，检查点分页使用同一个游标从界面直达 Storage。刷新时直接查询尚需对账的原 Run，保留统计复用一份操作列表。

Git 仓库的状态、分支和 Diff 预取归当前 Host 会话。切换连接时会释放其查询和缓存，从 B 切回相同地址的 A 仍是新会话。正在发布的分支、Diff 和 Git 索引结果只进入原会话，分支缓存继续按认证后的 Host 和用户保存。

SQLite 内存样本包含同一工作区的 6 万轮记录，每个对话 60 轮，取 9 次查询的中位数。旧查询传出 6 万行，约 176 ms。按对话过滤后传出 60 行，约 14 ms。建立工作区与对话的联合索引后，同一查询约 0.06 ms。样本中有 4 条待结算记录，局部索引将刷新查询从约 28 ms 降到 0.02 ms。按执行 ID 的查询复用原有主键。索引可重建，沿用现有 Storage 格式。

输入包括《Varin 全仓库全面深入优化路线图（校准版）》、后续三项重构提案和当前仓库。审计的文件行数、调用点数和目录依赖数用于定位代码。一次用户操作实际执行几次、耗时多少，以对应入口的测量为准。现行架构和既有资源优化分别见[架构说明](../architecture.md)、[资源设计](resource-optimization.md)和[性能测量](../performance.md)。

| 已经落地 | 本轮从哪里接着做 |
| --- | --- |
| 文件工具使用内容指纹和短引用，显式交付附件，普通文本写入已有直接路径，编码历史按需查询 | 把已有执行路径推广到文件及恢复接口，清理跨层参数和重复读盘 |
| 编辑器按工作区顺序发布脏缓冲，恢复屏障可要求立即发布；普通编辑器保存已通过 `file.writeText` 使用同一 Rust 租约和持久回执 | 移动、删除仍在 Host 抓取文件状态后再调用 Rust；将捕获、变更和恢复接到同一套文件事实 |
| Catalog 授权查询已有索引；正常聊天和 Driver 的模型派发、完成已复用请求快照 | 优化内容去重、工具结算和真实热点查询 |
| Windows UIA 已按窗口与元素标识查找，一次遍历解析一次窗口 | 验证指定窗口的定位成本，保留窗口销毁、句柄复用和同名目标的判断 |
| 设置保存失败的重复 PUT 已移除 | 统一字段所有者、提交入口和远端更新应用方式 |

## 交付边界与并行关系

| 整体交付 | 包含的工作 | 能独立演示的结果 |
| --- | --- | --- |
| 一．Rust 文件与运行时（M1.1–M1.4，加 Documents 与恢复的磁盘部分） | 类型化派发、授权与租约、文件执行和恢复、Catalog 与内容对象、虚拟工作区元数据 | 同一工作区从编辑器、Agent 工具和远端资源节点操作，查看结果、恢复和撤销，再重启核对原回执 |
| 二．Host、扩展与桌面壳（M2.1–M2.3） | 协议生成、反向调用、远端路由、服务装配与停机、扩展发行、业务服务与 Electron 生命周期 | 桌面、本地 Web 和远端资源节点按各自角色启动，使用真实扩展并带在途工作退出 |
| 三．多 Host 客户端与工作台（M3.1–M3.3） | 显式传输、事件解析、Host 会话、设置与查询所有权、三类对话及编辑器视图 | 从 A 切到 B 再返回 A，草稿、消息、审批、文件和查询结果各自正确，桌面及移动端交互可用 |

交付一和三可以同时推进。交付二可以同时改装配、扩展产物和桌面壳。三条线共享的接缝是 Documents 回执、Host 身份与能力、事件游标以及错误类型。接口提供方和消费方在同一份契约上验收。内部提交可按代码所有权组织，评审以完整调用链为单位。

## 一．Rust 文件和运行时

### 文件操作的输入、授权与完成

在协议生成器中为 `file.*`、`storage.*`、`recovery.*` 生成可直接派发的类型化请求。传输入口负责字段形状、必填与版本，随后移动请求体给处理函数。大正文沿现有分帧通道传递。领域处理函数负责有业务含义的约束，如目标是否属于已准入的源、恢复点是否适用于当前分支。清理旧 `sessionId` 分支和记录校验时，同时核对普通调用、持久记录读取、版本迁移三个入口。[协议生成器](../../scripts/generate-kernel-protocol.mjs) · [文件入口](../../kernel/crates/varin-kernel/src/runtime.rs) · [记录处理](../../kernel/crates/varin-kernel/src/storage/records.rs)

内部区分三种寿命不同的数据。

| 数据 | 创建者及内容 | 生命周期 |
| --- | --- | --- |
| 方法参数 | 协议解码器产生的目标、预期版本、操作内容和调用方提供的操作 ID | 本次请求 |
| 授权上下文 `AuthContext` | 授权所有者绑定实际 Host、grant、workspace、源根、范围和可撤销凭证 | 当前进程和授权代际。撤销、换根或换所有者后，等待中的工作重新判定 |
| 操作信封 `OperationEnvelope` | 文件执行者绑定操作身份、输入摘要、预期与目标状态、恢复归属、编码意图及按需的交付信息 | 持久层存对账所需的字段。进程内租约句柄和临时能力随工作释放 |

内部调用直接传这些类型。写新的持久记录时使用具版本的意图和回执，需按键查询或约束唯一性的字段进 SQL 列。旧 SQLite 行里的 `__xxx`、`textMutation` 等表示，由持久层读取器一次翻译。新旧记录返回同一领域类型，RPC 入参无法构造内部授权字段。迁入后删除该操作沿途的参数注入和过滤名单。[现有文件参数与回执处理](../../kernel/crates/varin-kernel/src/storage/file_resources.rs)

**一笔写入的顺序**是准入并等待资源 → 在原租约下读取基线、准备目标 → 持久登记意图并固定必要对象 → 校验当前所有权后执行物理变更 → 提交结果并发布通知。只有依赖 Storage 当前可变状态的步骤才回到所有者线程。打开句柄、正文哈希、编解码、临时文件写入和刷盘在工作线程执行。可合并的只读查询和同一事务内的写操作一并提交；持久意图必须早于可见副作用。等待授权或租约期间被修改的文件产生冲突。撤销先于执行准入时拒绝执行，已经进入物理提交的操作必须结算实际结果。

文件具有不同的比较依据。编辑器和普通文本工具比较原始字节的内容版本；显式附件固定不可变内容；完整快照还要保存原生元数据。移动同时锁定源与目标并携带两者预期，删除接受明确的目标身份和范围。冲突结果能区分源已变化、目标已存在和目标已消失。捕获根据用途返回状态、固定内容或快照，使用同一次被接受的观察。把远端实现放在拥有文件的资源节点，路径连同 workspace、Host 和源身份传递。[编辑器所有者](../../packages/web/application-host/lib/documents/authority.ts) · [变更执行](../../kernel/crates/varin-kernel/src/storage/file_mutation_tasks.rs) · [捕获](../../kernel/crates/varin-kernel/src/storage/capture_resources.rs)

**移动与删除。** 当前移动成功时，Host 取源、缺失目标和移动后目标的三次快照，Storage 另做两次 capture。普通源文件与移动后的目标在 Host 各读一次正文，缺失目标通过 lstat 判定。删除成功时 Host 读取源文件并由 Storage capture。按正文读取字节、元数据查询和 RPC 分别计量。执行端在原租约内接受预期内容版本，复用现有 rename／条件删除操作。成功回执给出目标修订号、字节数及可用的修改时间；冲突回执区分源缺失、源已变化和目标已存在，并带上原 API 所需的现状。Host 直接用回执通知编辑器。验收包括二进制、未知编码、符号链接、目录限制，以及丢失确认后同名路径又被创建的情况。[Host 文件操作](../../packages/web/application-host/lib/documents/authority.ts)

**线程和撤销。** Storage 维护活动授权的内存状态。发放及撤销的持久变更与内存可见性由同一所有者排序；一次撤销成功返回后，旧凭证不能再准入新副作用。进程重启后从持久授权重建，旧工作凭证失效。沿用已有 `BlockingPool` 承接可完成的文件或编解码工作。等待租约、常驻监听和长生命周期进程由各自的队列或监督器管理。池里的工作若要等同池排队的子任务才能完成，会造成饥饿，入池前要消除这类依赖。释放句柄向活着的所有者交还资源，停机时等待已接受的回执完成。[阻塞工作池](../../kernel/crates/varin-kernel/src/blocking_pool.rs) · [文件租约](../../kernel/crates/varin-kernel/src/storage/file_resource_leases.rs)

| 执行地点 | 最后一次本域准入与对账 |
| --- | --- |
| 本地文件 | Catalog 允许派发后，Storage 登记 started。物理提交前仍要检查取消、已生效的撤销、Integration 预留和目标身份。进入不可中断提交段的准入与撤销由同一所有者排序；越过该点就结算实际结果。崩溃后按原始内容和格式意图对账。[副作用执行](../../kernel/crates/varin-kernel/src/storage/file_effects.rs) |
| 远端资源 | 接收端按已认证的 principal、coordinator、authorityId 和 resourceEpoch 判断新操作能否准入。seal 可将授权推进 retaining 或 draining，原有工作仍需结算。断连后按原操作和原执行者查询 observe、文件或 Integration 回执，进程另取停止证据。[资源授权](../../kernel/crates/varin-kernel/src/storage/source_authorities.rs) · [远端桥](../../packages/web/application-host/lib/kernel/managed-source-bridge.ts) |
| 扩展 | 激活时绑定选版、完整性、期望配置和许可；调用按实例与 generation 寻址，回调 Host 能力时核对许可和取消。越过进程边界后区分正式结果、执行者停止和效果未知。host-tool-receipt-ack 是 Kernel 对收到回执的确认，执行者停止及实际效果须分别有证据。[扩展实例](../../packages/extension-host/src/broker-supervisor.ts) · [工具回执桥](../../packages/web/application-host/lib/kernel/tool-bridge.ts) |

### 恢复贯穿磁盘、会话与未保存编辑

Rust Storage 持有文件基线、轮次的首个 before／最终 after、磁盘变更意图和实际回执。Host Documents 管理工作区准入、编辑器写者、脏缓冲屏障和多文件编辑协调。客户端 Registry 发布精确编辑版本并保存草稿，拥有跨文件成组撤销的用户操作语义。Monaco 或 CodeMirror 可以承担单缓冲区内的编辑历史。扩展调用现有 `WorkspaceRecoveryAPI` 时也经过这些所有者。[Documents 职责](../../packages/web/application-host/lib/documents/DOCUMENTATION.md) · [恢复协调](../../packages/web/application-host/lib/recovery/journal-engine.ts)

“对话和文件一起回退”使用同一恢复操作 ID 关联会话目标、文件计划及受影响缓冲。Host 先取新鲜的脏状态，Rust 检查进程占用并提交能够对账的磁盘计划，收到确切结果后协调会话和编辑器完成。跨 Catalog、Storage 和编辑器的进度分别持久确认，断开后从已确认位置继续。草稿日志按实际文件串行读取与替换，避免 Windows 在读取句柄仍打开时拒绝替换。崩溃若发生在物理替换与回执提交之间，重启比较原始意图的 before、after 和现状；与两者都不符时返回外部改动冲突。整组达到目标后对用户显示完成。关闭标签再从 Files 树打开，应读到磁盘新版本；撤销恢复仍指向同一次操作。退出旧 Node 写入路径时，将没有原生后端的测试或受支持嵌入者显式绑定适配器，生产装配对每种发行角色选择唯一文件执行者。

对账必须能回答“哪一步已经发生”。同一操作 ID 和同一输入在确认丢失后返回原结果，复用 ID 却改变输入则报告冲突。若已经成功恢复部分文件，对账逐项确认原目标并继续尚未发生的部分；用户随后修改其中某个文件时保留该修改，返回具体路径与已完成范围。对于字节相同但显式编码选择不同的保存，结合持久格式意图判断，单看内容哈希无法还原用户的选择。

### Runtime、Catalog 与内容对象

- **活跃工具调用。** 由 `InvocationRunner` 持有 `AdmittedInvocation`，绑定 Run、epoch、原始 Operation、冻结工具契约和资源预留。等待前完成静态判断，醒来后检查取消、撤销、目标身份和资源所有权。复用同一调度路径处理单工具与批量工具，单工具直接使用已准入执行者；保留批量调用原有的并行与冲突顺序。跨进程输入、重启对账和未知结果仍由持久记录确定。工具名、命名空间、别名和渐进披露关系随声明登记，恢复旧 Run 读取原冻结契约。内置循环、受信 Driver 和策略入口共用准入及结算规则，各入口的公开能力和恢复方式继续由对应契约定义。[调用执行](../../kernel/crates/varin-runtime/src/invocation.rs)

  将 `PreparedToolCall` 的授权职责拆为入队前的静态准入与取得租约后的动态判定。冻结的契约、来源、参数、调用身份可复用；运行代际、资源归属、取消、授权和 Bot／Goal 状态在生效处判断。持久调用以 `ToolDispatched` 事务内的门控作最终裁决，可省去同一事实的重复查库。轻量只读调用可走 `durable=false`，拿到租约后、调用执行器前仍须通过同一门控。两条路径都应覆盖排队期间暂停 Bot 或更换 Goal。取消通知可提前唤醒等待者。[工具批量准入](../../kernel/crates/varin-runtime/src/batch_tools.rs) · [派发事务](../../kernel/crates/varin-runtime/src/catalog_execution.rs) · [Goal 与 Bot 门控](../../kernel/crates/varin-runtime/src/catalog_goals.rs)
- **结算与请求。** `settle_tool` 在事务内确认最终被接受的完成记录。若它就是本次准备的结果，直接返回对应内存投影；领域执行器已先登记其他正式结果时，加载获选记录，独立处理 executor 是否已停止。维持 `RequestPrepared`、取消或新输入检查、`ModelDispatched`、`ModelFinished` 的可观察区别。仅在状态可见性相同且实测提交成本值得时，将派发侧相邻记录纳入同一事务。[正式回执选择](../../kernel/crates/varin-runtime/src/catalog_execution.rs)
- **内容库。** 为同一 `ContentStore` 的写入者共享已验证对象缓存。进程内刚成功发布或已验证的不可变对象，去重写入可直接复用。冷命中检查已有对象，回收、替换内容库和深度校验分别负责失效或直接验证磁盘。并发硬链接发布、GC 标记期间的新引用均遵循现有 publication 保护。缓存随活跃内容规模测量内存，采用可释放的热集；缓存逐出只增加下次验证的成本。[对象发布与校验](../../kernel/crates/varin-runtime/src/content.rs)
- **读连接与查询。** Catalog 按数据域拆代码，`conversation.sqlite` 继续承载跨域原子事务。先用现有历史读、待办和活跃 Run 查询比较冷开连接、锁等待、结果反序列化及执行计划。对重复打开同一库的热查询按 Catalog 实例复用只读连接，归还前结束读事务和游标，关闭或切库时排空，冷启动按需打开。导出、一致快照、迁移预检按其事务寿命取连接。对 `runs.state`、`operations.phase/outcome/effect`、`waits.cancelled` 等候选逐条比较现有表达式索引、生成列或真实列。采用真实列时一次迁移回填、建索引并切换所有写入者，兼容输出的 JSON 在边界投影，避免两份状态独立更新。[现有 Catalog 表与索引](../../kernel/crates/varin-runtime/src/catalog.rs)

### 虚拟工作区的元数据格式

现有元数据将编码后的值作为树索引键。它同时保存命名空间、目录身份、inode 属性、硬链接组，以及子树分叉后不可见的外部命名空间。一次分叉可以共享旧根；文件重命名后，历史恢复点仍能解释当时的链接关系。[现有根、绑定与分叉](../../kernel/crates/varin-kernel/src/storage/workspace_metadata.rs)

**采用不可变根、结构共享和独立类型化值表 `workspace_file_metadata`。** 元数据索引覆盖 namespace 下的路径绑定、inodes、directories 和 links，值按规范编码和类型寻址。分支 head 与新元数据根在同一 Storage 事务发布。以 A 中的 `sub/dir1/f1`、`sub/dir2/f2`、`ext/f3` 共享 inode X 为例，以 sub 分叉出 B，B 枚举 X 应只得到前两个名字。`outside_namespaces` 保存原命名空间的目录 UUID，沿父目录解析链接到达该边界就停止。B 给 dir1 改名只更新路径索引、相关目录身份和必要祖先，回滚 B 的根后旧名字再次可见。A 始终能看到第三条链接。切换元数据根的成本与整次文件恢复的成本分别测量。

三个 UUID 索引继续使用 AVL。对 16,384 个键的独立 SQLite 测量中，256 前缀桶和 32 路扇出页分别把未命中节点缓存时的点查降到约 2 和 3 次。三种布局在同一热点集上均命中缓存。每次更新保留旧根时，AVL 的新增索引字节最少。实物挂载若显示缓存外点查成为主导成本，再结合目录改名、分叉和 GC 测量比较布局。[测量条件与结果](../performance.md#virtual-workspace-uuid-indexes)

迁移从实际持有关系追踪元数据根。枚举分支 base/head、修订、pin，以及 `workspace.filesystem`、`workspace.filesystem-pin`、`workspace.revision-filesystem` 和 `workspace.result-filesystem` 的语义及其配对 pins。普通数据根与元数据根按类型解释。恢复点、检查点、暂存发布及构建中的分支按实际持有的根或对象保活。普通数据 pin 可以在源分支删除后继续持有配对的文件系统根；以“删除源分支 → 升级 → 从 pin 分叉 → 释放 pin → GC”验收。根的存活期由最后一个引用决定。[配对 pin](../../kernel/crates/varin-kernel/src/storage/workspace_metadata_pins.rs) · [结果与修订](../../kernel/crates/varin-kernel/src/storage/workspace_results.rs)

按旧根去重转换，验证可达性、链接身份和存量句柄后原子发布格式标记及引用。中断后旧格式仍是权威或可按持久进度继续。旧句柄通过映射解析到新根，旧表示在引用完成迁移后由 GC 回收。

Storage 的 `load_node` 与只读连接的 `workspace_metadata_read::Reader::node` 共用不可变节点解码与校验。后者同时服务结果发布和编码查询，保留其取消和读事务可见性。热缓存按库实例及格式代际管理，只发布已提交节点。GC 也调用 load_node，在其数据库快照上标记可达边，缺失或损坏应中止本轮清扫。深度巡检旁路缓存读取原始行并复核哈希和索引，即使热缓存仍有完好副本也应检出损坏。[树读取](../../kernel/crates/varin-kernel/src/storage/state_tree.rs) · [只读入口](../../kernel/crates/varin-kernel/src/storage/workspace_metadata_read.rs) · [GC](../../kernel/crates/varin-kernel/src/storage/gc.rs) · [巡检](../../kernel/crates/varin-kernel/src/storage/maintenance.rs)

已知 HWND 的 Windows 桌面查询可直接校验窗口实例与 PID，按应用名或模糊目标查询仍走发现逻辑。

## 二．Host、协议、扩展与桌面

### 一个协议源，三个可见范围

以现有 kernel schema 标记方法所有者、请求与响应、权限范围以及数据通道。Host 私有 wire、公开 runtime 类型、扩展 SDK 生成各自的导出视图。共享值类型在所属包定义一次，通过类型导入或重新导出使用。可机械派生的简单 RPC 生成客户端方法；带流式正文、grant 绑定、取消结算或凭据访问的方法保留显式实现。Node 专属 embedding 传输和检索排序搬回各自消费者，浏览器及 SDK 包仅引入其公开依赖。[协议源](../../kernel/protocol/schema.json) · [生成器](../../scripts/generate-kernel-protocol.mjs)

反向调用共用分发、调用 ID、epoch 判定、在途登记及断线通知。模型桥持有编解码绑定、流帧顺序和回调排空，工具桥持有“尚未派发／已派发／执行结果未知”及执行者停止证据。先用简单桥验证公共接口，再让复杂桥接上相同的帧分发。协议重连时旧 epoch 回复只结算原调用。一次取消可以结束等待，释放资源要等其真实所有者确认。[模型桥](../../packages/web/application-host/lib/kernel/model-protocol-bridge.ts) · [工具桥](../../packages/web/application-host/lib/kernel/tool-bridge.ts)

远程资源接口用一张声明表表达方法、路径、请求与返回类型、所需权限、目标设备和流类型。Host 与资源节点复用契约，认证、配对、工作区范围和目标 Host 校验仍在接收端执行。错误由结构化 code、状态和可重试性驱动。`jobs`、`shell`、`sources` 仅在归属、租约和完成语义一致时共用处理器。远端版本按已声明能力选择调用方式，不能确定变更是否已派发时查询原操作。模型重试策略仍由 Rust 同时负责设置预览与实际判断，Host 等待服务端指定的退避时间。把整个规则解释器搬到 JS 会改变用户正则的匹配语义。[远端路由](../../packages/web/application-host/lib/harness/managed-remote-routes.ts) · [重试策略](../../kernel/crates/varin-runtime/src/model_retry.rs)

### Host 组装和服务职责

装配根创建配置与身份、内核适配、领域服务、外部连接、HTTP 与观察入口。每个模块声明启动依赖及需要排空的工作；域依赖接口，装配根注入实现。将 `lib/harness` 中的远端资源、实验、Web 工具、WorkingState 等归还其领域；`lib/kernel` 提供底层协议和适配，反向域回调由装配根注册。清理只转参的包装，保留真正做身份转换、平台选择和生命周期管理的边界。

停机先停止接纳新任务及事件生产，再排空已接纳任务、回调和回执写入，最后释放存储和内核。启动中途失败只清理已取得的资源；共享所有者按依赖方完成情况释放。结合现有 shutdown collector 和 deadline；纯资源释放可按逆序，具有跨模块依赖的排空顺序显式表达。桌面嵌入、独立 Host、resource-only 和 parking 选择各自的装配集合，冷启动继续按需加载。[Host 入口](../../packages/web/application-host/index.ts) · [停机实现](../../packages/web/application-host/lib/shutdown-runtime.ts)

| 服务 | 拆分后由谁负责 |
| --- | --- |
| Git 与 GitHub | Git 命令执行负责取消、退出码和输出；工作区域负责仓库身份及索引。归并现有 `simple-git` 调用后移除全局 warn 钩子。GitHub 路由用显式响应适配记录结果，撤掉对 `res.json` 的改写 |
| Computer 与 LSP | Computer 分离目标设备、请求生命周期和平台驱动；LSP 分离服务器选择、workspace 会话和进程监督。调用方断开后由原所有者完成回执、回收进程或保留共享进程 |
| 外部 Agent | 每个外部会话由一个串行状态所有者协调发送、重连、归档和审批。不同会话独立调度。Codex、Claude、Pi、ACP 适配器保留原生会话身份、能力与事件差异，历史和重连从原绑定恢复 |
| 隧道、认证和推送 | 隧道后端共享连接生命周期及同一配置来源，现有入口按调用方兼容。共用 cookie 和限流等基础处理，主体、凭据目的地及授权策略各自验证。移动推送在注册、撤销和实际通知收件均有接替后再迁出旧模块 |
| 知识与推理台账 | 建议仅将按 key、token、state 精确查找的推理台账迁入 SQLite。迁移保留尝试次数、unknown／terminal、去重键及实际结果，按 Host 核对条目与未结算操作后切换唯一写者。主知识图、语义向量和记忆保有各自的查询能力和数据寿命 |

推理台账的源文件是 `knowledge/<hostId>/semantic-inference/ledger.tdb`，与可重建的语义缓存分开。旧台账可能含有已提交但尚未 checkpoint 的记录，转换通过旧引擎的一致视图读取。已发送、结果未知的推理在迁移后仍显示未知，避免再次计费。[台账实现](../../packages/web/application-host/lib/knowledge/semantic/inference-ledger-engine.ts)

### 发行和 Electron

声明型内置能力保留 manifest、贡献清单、稳定身份、版本、权限、选版和来源信息。构建根据显式声明生成注册表与指纹，指纹覆盖随包的描述和所绑定实现的发行身份；安装器和运行时使用同一身份解析。清理这些内置项的空 `host.cjs`、对应打包与 ASAR 解包规则。`typescript-language`、`language-servers`、`workspace-recovery` 继续交付并验证可执行模块和资产，第三方扩展保有 broker／沙箱路径。`@varin/extension-react` 属于 SDK 边界，仓库内部引用次数不决定其公开生命周期。manifest 的结构校验可用现有 schema 校验器；跨贡献约束、诊断和版本兼容由领域代码验证。[内置构建](../../packages/extension-builtins/scripts/build-host-builtins.mjs) · [扩展架构](../extensions.md)

Electron 主进程按嵌入 Host、窗口、启动器、深链、更新和 preload IPC 组织。将注册表、登录 shell、程序定位等同步外部命令改为异步获取，首次需要时共享进行中的探测。UI 服务由实际监听者绑定端口并返回地址；窗口在 preload 就绪后通过一个有生命周期的通道接收桌面事件。启动前收到的深链在目标窗口就绪后交付一次。桌面应用图标统一 `dataUrl`，兼容读取旧响应；先查清每个 SSH 和本地文件命令指向用户设备还是选中的远端 Host，再用同所有者的接口替换。桌面切到远端后，本机选择器、浏览器登录状态及本地资源仍有明确的设备归属。[Electron 入口](../../packages/electron/main.ts)

## 三．客户端状态、传输与对话

### 连接会话及设置

`HostSession` 是一个已认证 Host 连接的生命周期所有者，持有端点、身份、传输、查询缓存、订阅和取消信号。缓存的业务键包含所需的 principal、workspace、仓库或会话身份。连接代际用于丢弃已退休实例的晚到结果；持久草稿绑定稳定的 Host、用户和会话身份，重连时仍能找回。桌面本机能力单独持有 local Host 传输。查询、上传、文件链接和扩展租约显式选择目标。

切换 A → B 时先停止 A 上新的界面提交，把 A 的脏编辑和待保存草稿写到原所有者；屏障失败时保留原编辑器和可重试状态。B 验证连接与身份后一次切换活动指针，释放 A 的视图订阅和客户端读取。A 上已经派发的 Agent 任务继续按 A 的执行记录结算。连续切换时只允许最后一个仍有效的请求发布活动会话，晚到的保存回执只更新原草稿。沿用现有编辑器切换屏障。[编辑器会话](../../packages/ui/src/lib/documents/session.ts) · [远程观察](../../packages/application-client/src/transport/observation-transport.ts)

字段的 UI 分类和持久作用域分别登记。终端 Shell 随 Host 加载，字号、输入偏移和键盘模式随设备保存。通用和外观页面通过同一 Host 设置所有者读取 PWA 安装名称与方向，键盘模式沿用本机设置。[本地切片](../../packages/ui/src/stores/useUIStore.ts) · [外观差量](../../packages/ui/src/lib/appearanceAutoSave.ts) · [设置读写](../../packages/ui/src/lib/persistence.ts)

| 字段组 | 目标作用域与旧值归宿 |
| --- | --- |
| 设备布局、输入及字体 | 面板尺寸、内容宽度、padding、圆角、inputBarOffset、mobileKeyboardMode、diff／Git 显示方式、字号和字体族跟设备。目录面板历史还按 Host、工作区及目录寻址。优先用本机已有明确值，其次用当前 Host 的存量值作一次性种子，最后取平台默认。 |
| Shell 与服务配置 | terminalShell、terminalLoginShells 随执行环境解释，清退无 Host 标识的浏览器副本。优先用对应 Host 已有值，缺失时采用目标端默认；远端工作区以实际执行端可用 shell 为准。项目、权限、保留／恢复、Goal 默认、文件编码和服务端语音配置归各自的 Host／项目所有者。 |
| 编辑器自动保存 | 本稿建议 autoSaveEnabled 跟设备，由当前编辑器根据 dirty、saving 和编辑 revision 触发，写入仍经文件所有者。若产品要求跨设备同步，则将该字段列入用户偏好。[实际触发点](../../packages/ui/src/components/workbench/ResourceEditorHost.tsx) |
| 通知 | 事件规则、模板及摘要策略建议由 Host 管理；本机展示、窗口聚焦策略、角标和原生推送许可归设备。当前 Host 入口直接读取 notifyOnCompletion，且用 notificationMode 决定本机桌面派送。各类通知和模板要逐项核对实际消费者。迁移同时覆盖嵌入桌面、Web 展示及手机 token 注册和撤销，确保桌面静音时手机仍可按其偏好接收。[通知派送](../../packages/web/application-host/index.ts) · [手机注册](../../packages/ui/src/apps/useNativePushRegistration.ts) |
| 阅读偏好与模型列表 | 推理过程、轮次收起、渲染方式及代码换行归用户偏好，个人部署由当前 Host 承载。有多个主体时按用户隔离。收藏、隐藏和模型排序绑定该 Host 的模型目录和用户。旧目录历史或模型标识仅在能确定来源时导入。 |

首次导入区分旧存储中实际存在的值和初始化时补入的默认值，迁移标记与该作用域数据一起保存。后续切 Host、重试迁移和旧客户端的迟到写入不能覆盖本机新值。页面只提交字段差量；加载或接收远端设置只更新投影。多个客户端编辑不同字段时保留双方结果。[设置目录](../../packages/application-client/src/settings-catalog.ts)

### 传输、查询和观察

在 `application-client` 提供显式 Host 传输，统一请求身份、URL、鉴权刷新、relay 选择、取消及错误投影。Web、移动端和 Electron 通过装配提供平台差异。迁完 Host 调用点并覆盖绝对 URL、文件资源及本地目标后撤去全局 `window.fetch` 补丁。普通外部 HTTP 保持浏览器自身的发送方式。清理无平台实现、无转换的多层 API 转发，按领域拆分 DTO，并让现有公开包继续导出原类型名。[现有 fetch 入口](../../packages/application-client/src/transport/runtime-fetch.ts)

共用的 SSE 解析器只消费字节流，处理跨包 UTF-8、CR/LF、注释、多行 data、event、id、retry 和结束边界。订阅者决定游标何时确认、何时重连、结束是否可恢复；二进制事件使用现有协议。远程观察继续使用复用连接、流控和活动视图保活。Git 与 PR 每个查询由一个 Host 范围的所有者管理在途读取、观察者和失效，页面订阅同一结果。修改仓库后按其身份失效，换账号或主机时释放相应缓存。[事件订阅实现](../../packages/application-client/src/transport/runtime-event-source.ts)

撤除全局补丁同时验收脚本请求与浏览器自行装载的资源。Markdown 的外部图片、项目资源和需授权的原文件分别走原 URL、资源地址和显式 runtimeFetch。iframe、附件预览及相对路径按原资源归属解析，Monaco worker 从应用资源 URL 创建。浏览器的标签和 worker 加载不会调用页面替换过的 fetch。直连、relay、带子路径的部署和切换 Host 时，核对资源来源、鉴权、旧 URL 释放和外部图片请求头。[Markdown 图片](../../packages/ui/src/components/chat/markdown/useMarkdownImages.tsx) · [Monaco worker](../../packages/ui/src/lib/monaco/runtime.ts)

### 三类对话和页面

依赖方向为“原生、外部或群聊视图 → 草稿和附件交互 → 展示组件”。输入框提供正文区、附件区、动作区与发送区，保留已有模型、思考强度、权限、语音及移动端布局。草稿提交共享快照、附件准备、失败恢复和重复点击处理；原生 Thread 决定排队与审批，外部 Agent 解释其会话交付状态，群聊按成员提及、监听和协作投递。草稿和上传归到原会话，点击空外部草稿不会生成历史会话。结构化模型项身份由协议或投影提供，历史长度前缀 ID 只在读取边界解析。

RemoteInstancesPage 按设备目录、连接详情和操作表单拆分。GitView 与 PullRequestView 共用 Host 会话下的仓库远端查询，同仓库同时打开两个面板只发起一组在途读取。删除远端后，两处订阅都收到最新列表。PR 状态的重试和等待队列随连接释放。筛选、选择和滚动留在各自视图。ChatTimeline 将流式行、已完成轮次和滚动锚点分开订阅，保留轮次收起、跳转、选择和移动端手势。Registry 持有缓冲、选择、未保存版本以及组撤销；跨文件计划、磁盘准入和持久恢复由 Host 与 Rust 协调。一次跨文件修改后，用户仍能执行一次撤销恢复整组文档。[外部 Agent 体验与契约](external-agent-integration.md) · [工作台架构](../workbench.md)

## 各条线何时可以交接

| 接缝 | 提供方交付 | 消费方如何确认 |
| --- | --- | --- |
| Storage → Documents／Recovery | 带源身份、输入版本、操作 ID 和可对账结果的文件接口；真实磁盘后端 | Host 通过该接口完成普通编辑、竞争写入和联合恢复，删除原链路上多余的 capture、上传、比较或补偿步骤 |
| Host → 客户端 | 按目标设备解析的路由、结构化错误、可恢复的事件游标；对外能力版本 | Web、移动端、桌面在直连和 relay 上使用同一契约；只有本机提供的能力仍明确指向本机 |
| Host → 扩展与发行 | 内置项的声明、可执行项的入口与资产指纹；可排空的调用所有者 | 从实际发行产物选择、启用、禁用并替换扩展，核对 SDK 公开导出；检查声明型项没有多余可执行包，真实模块可加载 |
| 客户端 → 编辑器／三类对话 | 与连接寿命绑定的设置、查询和草稿提交接口 | 页面通过稳定接口切换会话并恢复草稿，原先散在页面里的同字段写者、过期轮询和透传层随消费方迁完一起移除 |

## 数据切换与发行

私有 Host／kernel wire 随同一发行构建协调升级。远端 Host、资源节点、移动端和已安装扩展有各自的升级节奏，新增字段或方法通过能力协商或版本化契约启用。旧设备无法执行新语义时，在发起变更前返回可理解的能力状态。冻结的 Run、公开 SDK、已发出的文件引用以及未完成的操作各用其原始身份解释。

Storage、Catalog 和推理台账分别指定迁移入口和完成标记。新表示写入独立目标或同库事务，在原入口停止并发写入的窗口核对结果，再切换唯一写者。中断后按标记恢复；遇到更新版本的库时保留原文件。迁移前可回到原程序和原数据，迁移提交后的发行回退需恢复配套备份或使用明确支持该格式的版本。历史适配集中在旧格式读取器，清退条件由实际支持的升级起点、仍可达的记录和发行说明决定。完成的设计按领域更新架构、运行时、资源、扩展及运维文档。

Catalog 与 Storage 分别独立演进。Storage 24 读取格式 22、23，并在独占事务中转换旧叶节点，更新其私有元数据根的持有方。被冻结的发布回执以映射解析私有根，普通数据引用沿用原有标识。台账在首次实际打开时迁移，admit、settle、read、list 或 retireScope 都可能先到。并发首访共享初始化，确认迁移及原操作状态后再准入新的推理。分别测量常规启动和第一次台账访问的耗时。[台账打开入口](../../packages/web/application-host/lib/knowledge/semantic/inference-ledger.ts)

Storage 预检报告当前、新建、可升级或不支持。打开流程拿到该库的独占所有权后才执行转换。没有元数据引用的老库直接完成 schema 检查和格式标记提交。未知或更新格式保留原数据。[Storage 打开与预检](../../kernel/crates/varin-kernel/src/storage/core.rs)

## 整体验收

用同一数据、构建类型和平台与 `0060d1b1f` 对比。优先复用现有 native 测试、真实浏览器流程和测量脚本，分别记录冷启动、热运行及任务结束后的空载。操作数量和结果能支持结论时直接采用；报告时延或内存时注明环境、样本和测量区间。[测量入口与限制](../performance.md)

| 场景 | 验收观察 |
| --- | --- |
| 本地与远端文件 | 新建、连续编辑、移动、删除、固定交付；GBK、混合换行、权限变化和竞争写入。磁盘字节、冲突原因、回执和链接目标正确。记录 Host 正文读取、RPC、actor 往返、哈希字节及事务次数 |
| 恢复与分叉 | 会话和文件一起回退及撤销；编辑器有脏缓冲；活动终端退出后重试；落盘后丢失确认；旧快照、有硬链接的子树 fork 再重启和 GC。核对磁盘、重开编辑器及历史根三个视角 |
| 聊天与存储 | 普通聊天、单工具、并行工具、等待中撤销、Driver 重启。比较快照／对象读取、只读连接打开、锁等待、提交量和空载内存；确认已有正式回执与未知执行结果的处置 |
| Host 与发行 | 冷启动到首次可用、大包校验、扩展选择与禁用、第三方沙箱、真实内置模块、断开后排空和 parking。核对实际发行内容、首次请求开销、停机后存活的工作者 |
| 多 Host 与界面 | 直接／relay、移动／桌面；A 有草稿和运行中任务，切 B 再回 A；两端同时改设置、事件流断线续接、三类对话发附件、Git 多视图和跨文件撤销。核对数据归属、重复写入、活跃观察和关键视图渲染次数 |
| 浏览器资源 | 在撤除全局 fetch 补丁的构建中打开本地及远端 Markdown 图片、附件 iframe、带相对资源的预览和 Monaco 编辑器。切 Host 后旧资源不得改用新身份发请求，公开图片和应用静态资源不得携带 Host 凭据 |

## 评审决议与实施时要取的证据

| 议题 | 决议 | 剩余验证 |
| --- | --- | --- |
| 元数据 | 不可变根、独立类型化值表与 AVL 索引，按全部持有者迁移 | Storage 测试覆盖硬链接子树、历史根与 GC。Windows 已实测 WinFsp 挂载、外部进程文件访问和分叉隔离。FUSE、FSKit 仍需实际挂载验收 |
| Catalog | 活跃操作和待触发 wait 继续使用表达式部分索引，保持现有格式 | 现有测试和 SQLite 布局对照支持此取舍。生产历史负载可继续测量长距离锚点查询 |
| 工具准入 | 冻结契约和身份进程内复用，各执行端保有动态准入；持久及轻量只读路径分别覆盖 | 排队中撤销、派发后断线、回执丢失，核对实际效果与停止证据 |
| 设置 | 设备呈现和输入独立保存，执行环境、用户阅读偏好及通知按字段表路由；自动保存跟设备是产品建议 | 两端同 Host、同端跨不同 OS 的 Host、旧客户端及迁移中断 |
| 发行 | 私有 Host／kernel 同版，三个存储域独立触发格式转换；远端按能力协商，SDK 保留公开导出契约 | 带数据升级中断、首次台账访问、跨版本节点及公开 SDK 消费方 |
