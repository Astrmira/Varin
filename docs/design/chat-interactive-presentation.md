# 聊天内呈现与交互：设计提案

**基于 `5f53f7bf8` 的设计提案。** 参照《聊天内 Web 呈现与交互能力全景报告》的五个层次（展示、操作、计算与状态、数据联动、真实工作流），对照 Varin 现有实现，补上用户实际会碰到的缺口。多数缺口比看上去小：不少能力已经存在，只是入口藏着、模型不知道，或者呈现粗糙。本稿只新增一种声明式块。

这是方向，不是脚本。代码里有更合适的位置或形态时，跟着代码走，并记下原因。

## 现有载体与分工

| 载体 | 擅长 | 现状 |
| --- | --- | --- |
| Markdown | 文字、表格、代码、公式、Mermaid 图（含 xychart 柱状图、折线图） | 流式渲染；表格可复制下载；Mermaid 可缩放、导出 |
| `varin-ui` 声明式块 | 收集输入（`choice`/`input`/`form`）、导航（`disclosure`/`tabs`）、引用（`object`/`embed`） | 不开 iframe；复制、导出、群聊有可读退化 |
| `render_ui` HTML 作品 | 计算、联动、自定义画布和模拟 | 沙箱运行，状态按分支保存，可框选引用、下载 |
| 平台卡片 | `dispatch`/`send` 任务卡、审批、提问 | 程序化渲染，不需要模型写 |

一个容易忽略的事实：声明式块之间没有联动，一个块的值不会改变另一个块。报告里的"计算与状态"（调滑块、图表跟着变）因此只属于 HTML 作品；声明式块负责展示、收集、导航和引用。下面每项新增都按这条边界放。

## 取舍时的事实与成本

- **每种声明式类型都有持续成本。** 模型要按需读一份 schema；复制导出（`conversationUiText`）、群聊（`GroupReplyContent`）、修订之间的状态迁移都要跟着处理。只在 Markdown 做不到、又能退化成可读文本时才值得加。
- **声明式块挂载就要和 Host 往返。** 每个块挂载时注册片段、连接视图并保持监听，卸载时断开（[useDeclarativeUi.ts](../../packages/ui/src/lib/interactive-ui/useDeclarativeUi.ts)），虚拟列表滚动会反复触发。这套机制服务于需要保存的状态和 `resource_read` 观察，纯展示的块用不上。
- **平台样式代表平台在说话。** 数据来源、"已核实"之类是模型的说法，应该以模型写的文字出现，并带上可以点开的真实来源；平台不替它出具标记。所以本稿不引入 provenance 字段或徽标。
- **前端渲染层不向第三方发请求，也不自己写文件。** 拉网站 favicon 会泄露用户在看什么；写进工作区要走文件 owner 的权限，而模型本来就能用文件工具完成。
- **模型说明放在 `render_ui` 的按需元数据里**（[interactive-ui-tools.ts](../../packages/extension-builtins/src/interactive-ui-tools.ts)），写事实和代价，不写规则或固定用法。

## 一、HTML 作品

- **桌面菜单入口。** 内联作品右上角的 ⋯ 按钮只在触屏显示（[InteractiveUiCard.tsx](../../packages/ui/src/components/interactive-ui/InteractiveUiCard.tsx) 的 `more` 按钮），桌面只能右键或按菜单键，很多人不知道。悬停或焦点进入作品时显示同一个按钮即可；要不要再单独露出"展开"，按实际视觉判断。
- **图表上右键。** `ownsMenu` 把 `canvas`、`svg` 交给浏览器原生菜单（[frame.ts](../../packages/ui/src/lib/interactive-ui/frame.ts)），铺满的图表在桌面上右键拿不到宿主菜单。改为 canvas、svg 也打开宿主菜单；输入控件、链接、可编辑区域、音视频和 `role="application"` 等仍保留原生菜单。页面自己处理右键时会阻止默认行为，宿主已经检查这一点，所以有自定义右键的作品不受影响。Electron 里 canvas 原生的"另存图片"会随之消失，由下面的"保存为图片"替代。
- **保存为图片。** 菜单加一项，复用框选引用已有的两条管线：桌面截图，以及 frame 内的 DOM 重绘（已把 canvas 转成图片）。DOM 重绘经过 `foreignObject`，作品里的外部图片和网络字体不会出现在结果里；桌面截图没有这个问题，但只截可见区域。
- **源码高亮。** `UiSourceView` 现在是裸 `<pre>`；Markdown worker 已有按行高亮（`highlightLinesInWorker`），可以直接用。
- **修订不加选择器。** 每个修订显示在产生它的那次调用处，"最新"链接按需打开最新版本（[latest-revision.ts](../../packages/ui/src/lib/interactive-ui/latest-revision.ts)），历史视图不会被改指向新版本。
- **网络模块加载失败。** 现在只提示"脚本加载失败"。模块脚本的 error 事件说不出是哪个依赖失败，但 frame 知道 importmap 里哪些是网络地址：提示里列出这些依赖，说明可能是网络受限，用户能据此判断。frame 里的提示文案写死了中文，顺手改成由宿主翻译。
- **地图。** 能力已经在：沙箱没有 CSP，页面自带的 importmap 会合并进来，作品今天就能 import leaflet。只需在 `render_ui` 示例里写两条事实：地图瓦片请求会把用户在看的位置发给瓦片服务方，公共 OSM 瓦片有使用政策和署名要求；点之间的连线不包含通行时间和真实路线。

## 二、沙箱内置样式

- **现状。** `@varin/ui` 提供 `install`、`button`、`field`、`status` 四个函数，样式由 `install()` 用脚本注入（[builtin-modules.ts](../../packages/ui/src/lib/interactive-ui/builtin-modules.ts)）。流式预览时脚本不运行，所以作品提交前这些样式都不生效，靠扩充 JS 原语加快流式首屏是做不到的。
- **方向。** 把一份按类名使用的样式直接放进 frame 文档：卡片、自动换列的网格、行与堆叠、数字指标（等宽数字）、徽标、进度条、分段按钮、滑块旁的数值。作品写类名就能用，流式阶段已经生效，并继承主题变量。类名带 `varin-` 前缀，不写类名的作品不受影响；现有四个函数保持兼容。HTML 下载复用 frame 文档，导出的单文件自带这份样式。
- 示例里说明有这些类名可用，不要求使用。也不做"口径脚注"原语，作品里的文字本来就是作者写的。示例里可以陈述一个事实：除非作品写明，读者分不清示例数据、用户给的数据和查来的数据。

## 三、声明式块

### 3.1 `choice` 的呈现

- `choice` 和 `ask_user` 共用 `QuestionChoices`（[question-controls.tsx](../../packages/ui/src/components/ui/question-controls.tsx)），选项一律逐行平铺，选项一多就很长。选项多时改为可搜索的菜单，数量阈值由实现决定，两边一起受益。数据格式不变，不新增 `select`。
- 不新增 `segmented`。声明式块之间不联动，"月度 / 年度"这类视图切换就是 `tabs`，作为回答就是 `choice`。标签少的 `tabs` 可以用分段样式，这属于视觉判断。
- 多选显示已选数量。没有 action 的多选本来就按分支保存勾选状态，这样就覆盖了清单场景，不新增 `checklist`。

### 3.2 `range` 直接输入

数值可以点开直接改，超出范围时夹到边界。`input` 没有默认值字段，所以不做"恢复默认"。

### 3.3 新增 `cards`

本稿唯一新增的类型。报告里最常见的展示形式是卡片、网格和指标；Markdown 表格能做对比但没有层次，为此开一个 HTML 作品又太重。

```ts
type UiCardsNode = {
  type: 'cards';
  key?: string;
  label?: string;
  items: {
    key?: string;
    title: string;
    value?: string;   // 需要突出的数字或结论，例如 "¥12,400" 或 "推荐"
    detail?: string;  // 简短 Markdown
    fields?: { label: string; value: string }[];
    ref?: string;     // 原生对象引用，点开走原 owner
  }[];
  note?: string;      // 模型写的说明，例如数据来源和时间
};
```

- **只展示，不可选择。** 需要用户选的时候用 `choice`，它的选项已经能带正文。
- **不建 UI 视图。** 没有要保存的状态，不注册片段、不连接视图；引用走消息正文的引用（选中文字、块菜单）。
- **退化。** `conversationUiText` 输出标题、数值和字段列表；`GroupReplyContent` 直接渲染，`ref` 走 `GroupObjectLink`。`conversationUiText` 里写死了中文标点（`：`、`、`），新类型沿用时一并考虑。
- **布局。** 随宽度自动换列，窄屏单列；不做轮播。
- **暂不支持图片。** 会话图片要经过媒体 owner 读取，声明式块目前没有这条路，有需求时再加。

### 3.4 图表：先用 Mermaid xychart

- Markdown 渲染不挑 Mermaid 类型（[MarkdownRendererImpl.tsx](../../packages/ui/src/components/chat/MarkdownRendererImpl.tsx)），内置的 `beautiful-mermaid` 支持 `xychart-beta` 柱状、折线和组合图。用仓库里的版本本地渲染过样例，SVG 和 ASCII 两种模式都能出图。主题色、缩放、复制源码和下载 SVG 都已经有，群聊同样走 Markdown 渲染。
- 缺的是：仓库里没有测试和说明，模型不知道可以这样用；没有饼图和散点图；没有悬浮读数。
- **方向。** 在真实界面确认 xychart 在明暗主题、窄屏和群聊里的表现，加一个渲染测试；在 `render_ui` 示例里写一句：静态柱状、折线图可以直接写成正文里的 `xychart-beta` 块，不需要作品。需要跟随输入变化、悬浮或筛选的图表仍是 HTML 作品。
- 原生声明式 `chart` 本轮不做。饼图、散点或悬浮读数成为常见需求时再评估。

### 3.5 本轮不做：`quiz`、`draft`

- **`quiz`。** HTML 作品今天就能逐题判分；也可以每题一个 `choice`，下一轮由模型判分，还能按回答调整难度。声明式 quiz 要把答案写进消息源，复制和导出会直接剧透。等学习场景常用了再做。
- **`draft`。** 现有"可选草稿"（选项带正文，compose 填入输入框）已经覆盖"改了再讨论"，输入框本身也能编辑。原地编辑加"保存为文件"，等于前端自己写文件，需要走文件 owner；让 Agent 写文件今天就行。

## 四、原生对象卡

- **现状。** 任务有头像和状态；计划显示 `完成/总数`；恢复点有状态；用量显示 token 数。真正薄弱的是资料引用和文件：资料的标题直接用了原始 ref（[native-objects.ts](../../packages/ui/src/lib/interactive-ui/native-objects.ts) 的 `resolveNativeObject`），文件只显示完整路径。
- **资料。** 用会话里已有的资料记录（和 `ThreadMaterials` 同一来源：抓取结果的标题和最终网址）显示标题和域名；引用带 `startLine`/`endLine` 时显示行号范围。不请求网站 favicon。
- **文件。** 文件名为主、目录次要，加类型图标。文件 ref 里没有行号，不显示行号范围。
- **群聊。** 群聊的对象链接是 `GroupObjectLink`，信息来自发布这条回复的执行，和单聊不同。本节改单聊；群聊是否跟进，看 `GroupObjectLink` 能拿到什么。

## 五、表格、媒体与触屏

- **表格放大查看。** 在现有复制、下载按钮旁加"放大查看"，在对话框里用同一份数据（`extractTableData`）显示，排序只在这个视图里做。聊天里的表格保持原顺序：表格装饰作用在渲染后的 DOM 上，就地排序会让屏幕顺序和引用拿到的源顺序对不上，重新渲染时也会被重置。
- **音视频。** `ThreadMedia` 只预览图片。会话里的音频目前来自 MCP 工具输出，没找到产出视频的路径。音视频用浏览器原生控件内联播放，沿用现有的读取和 ObjectURL 释放逻辑；不做自定义播放器和时间点引用。
- **改图对照不做。** `image_edit` 可以有多张原图加蒙版，前后对比只在单张原图时成立，结果里也没有配对信息。
- **触屏。** 声明式控件在触屏下点击区域偏小（提交按钮最小 34px），按平台触控尺寸放大。超高作品在手机上：frame 已把滚动意图报给宿主，不会卡死在嵌套滚动里；要不要折叠长作品，等真机上看到问题再定。

## 以后再说

- **导出到工作区。** HTML 下载已经是能独立运行的单文件（带 `@varin/ui` 和当前状态）。要进项目，可以让 Agent 用 `resource_read` 读源码再写文件。由按钮直接写入是前端发起的写操作，需要单独设计权限和确认。
- **其他。** 原生 `chart`、`quiz`、`draft`、卡片图片、轮播、改图对照、群聊里的交互动作。

## 做完的样子

- 桌面鼠标悬停一个 Chart.js 作品能看到菜单入口，在图表上右键出宿主菜单；自定义右键的作品照常工作。
- "保存为图片"在桌面和网页端都能出图，图里有 canvas 内容。
- 用了新类名的作品，在流式生成过程中就有样式。
- 选项很多的 `choice` 和 `ask_user` 都能搜索；旧消息照常显示。
- `cards` 在单聊、群聊、复制和 Markdown 导出里都可读，挂载时不产生 UI 视图请求。
- `xychart-beta` 有渲染测试，在明暗主题和窄屏下可读，模型能在 `render_ui` 示例里读到它。
- 资料对象卡显示标题和域名，渲染时没有第三方请求。
- 表格放大视图能排序，聊天里的表格顺序和引用不变。
- MCP 工具返回的音频能播放，组件卸载后释放。

## 文档

各项落地后写进 [interactive-content.md](../interactive-content.md)，全部完成后删除本文件。
