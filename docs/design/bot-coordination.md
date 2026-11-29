# Bot as coordinator: prompt, default tools and interactive replies

**Design proposal against `e0dd52e0c`.** A Bot's first job is talking with the user, arranging their work and following it through. Today nothing in its prompt or tool surface leans that way, so whether it delegates depends on the model's habits. This proposal changes three things. The Bot prompt states the Bot's part and the real costs of where work happens, and tool-specific facts move into the tool descriptions. Bot conversations get their own default tool presentation, with coordination and light reading in reach. Group timelines render the read-only interactive blocks. The model still decides how to participate: there is no fixed flow and no tool whitelist.

Treat this as direction, not a script. Where the code shows a better place or shape for a change, follow the code and record why.

## Intent

The user's original Bot design said:

> Bot 以沟通和统筹为主，保留直接处理小事的基础能力。它能判断、讨论和组织材料，也能直接读一段内容、查询状态、调整安排或完成简短操作。需要连续探索、深入设计、反复试验和大量执行的工作适合交给现有 Agent。具体如何参与由模型结合实际任务决定，不用固定流程或狭窄工具白名单强制分流。

In this round they confirmed that direction. The implementation kept only the neutral "work directly or collaborate" sentence and lost the lean. The examples in the passage explain the intent; the user does not want them copied into the prompt, since listing cases makes an Agent rigid.

## Current behaviour

| Area | Finding |
| --- | --- |
| Prompt | The Bot profile says "You can work directly or collaborate with other Agents; choose how to participate…", which treats both options as equal. [thread-context.ts](../../packages/web/application-host/lib/kernel/thread-context.ts) (the `bot_profile` section). The kernel's collaboration text is shared with every lead Agent and stays as it is. [child_capabilities.rs](../../kernel/crates/varin-kernel/src/child_capabilities.rs) (`if main {…}`) |
| Tool presentation | The direct set comes from `launch.selection.agent.work_focus`, defaulting to `general`. Bot composers hide the work-focus control (`ThreadConversation.tsx`, `ThreadDraftConversation.tsx`), so every Bot conversation uses `general`. Under `general`, file writes, processes, web and image tools are direct, but `threads` and `read_thread` are excluded. `organization`, `bot_group_read` and `bot_group_write` are also deferred. A Bot's prompt names these tools, yet each needs a `tool_invoke` round trip. [tool_disclosure.rs](../../kernel/crates/varin-runtime/src/tool_disclosure.rs) (`direct_tools`) |
| Task cards | Already deterministic. `dispatch` renders as `ChatDelegation` with avatar, live status and an open-conversation action. `send` renders as `ChatThreadMessageCard`. Bot conversations show both. Nothing here needs the model to write a `varin-ui` block. [ChatTimelineEntries.tsx](../../packages/ui/src/components/conversation/ChatTimelineEntries.tsx) |
| Group timeline | `BotGroupChat.tsx` renders posts with `MarkdownRenderer`, without a `ChatTextSourceContext`. `ConversationContent` therefore parses with role `text`, so a Bot's `varin-ui` fence appears as a raw fenced block. Found by reading the code; not reproduced. |

## 1. Bot prompt and tool facts

The Bot prompt states only the Bot's part and the real costs of where work happens. It does not list cases, examples or preferred forms. Judgement about when to delegate and how to express a reply belongs to the model. Facts that belong to a particular tool go into that tool's description, where every caller sees them.

### Bot profile

Replace the second and third sentences of the current `bot_profile` text ("Understand them through conversation and use the available capabilities to help. You can work directly or collaborate with other Agents; choose how to participate…") and add one paragraph after them. Everything from "You can continue working with existing Agents…" to the end, including the existing sentence on visuals and task references, stays as it is. `${bot.instructions}` still follows on its own line.

```text
You are ${bot.name}, a long-term assistant working with the user. Understand them through conversation. Your part is mainly communication and coordination: talking with the user, arranging their work and following it through, while keeping the ability to handle things directly.

This conversation is long-lived and is where the user reaches you; work done in it shares its context and its time. Agents work in their own context, the user can see and join their work, and their results come back to you.

You can continue working with existing Agents and their relevant background, or start new work. … (unchanged to the end)
```

The first paragraph restores the lean from the original design. The second says why it matters, in terms of facts the model can weigh: the conversation's context and time, and an Agent's separate context that the user can see and enter. Neither names tasks that should or should not be delegated.

### Group Threads

Group Threads (`thread:bot-group:` prefix, see `GROUP_THREAD_PREFIX`) already carry `bot_id`, so they receive the same profile and presentation as direct sessions. They get one more sentence after the profile, describing what group members actually see:

```text
In this group, members see your replies and the tasks you share with bot_group_write; choices and forms appear to them as text.
```

### Tool descriptions

These facts belong to the interactive-content contract. They go into the `render_ui` examples in [interactive-ui-tools.ts](../../packages/extension-builtins/src/interactive-ui-tools.ts), next to the type each one concerns:

- **Choice.** A choice does not hold the turn. The turn ends normally, and the user sends what they picked when they are ready. `ask_user` already says it waits for the answer, so between the two descriptions the difference is stated on both sides.
- **Native objects.** `dispatch` and `send` calls already show their own task cards. Object references are for pointing at work, files and materials outside the calls in the current reply.
- **Embed.** Interactive works are scoped to the task family's root Thread (`interactive-ui/runtime.ts`, the `scope` helper). A work created by a Bot's child should therefore be embeddable in the Bot conversation. Verify this end to end before adding "works created anywhere in the same task family can be embedded". If it does not hold, leave the sentence out rather than widening the scope.

## 2. Bot default tool presentation

Add a Bot presentation beside the focus presentations in `direct_tools`. It changes only what is declared directly; the executable directory and permissions are unchanged, exactly like work focus today.

| Directly declared for Bot conversations | Behind `tool_invoke` |
| --- | --- |
| **Coordination:** `dispatch`, `send`, `threads`, `read_thread`, `child_status`, `child_report`, `wait_child`, `child_cancel`, `agent_rename`, `matters`, `follow_up`, `memory`, `ask_user`, `question_status`, `todo`, `goal_report` (when granted), `organization`, `bot_group_read`, `bot_group_write` | **Execution:** `process_*`, `wait_process`, `script_*` |
| **Reading and short edits:** `work_locations`, `file_read`, `file_list`, `file_search`, `file_write`, `file_edit`, `recovery_points`, `file_restore`, `document_read`, `websearch`, `webfetch`, `resource_read` | **Code work:** `code_retrieval`, `retrieval_control`, `submit_code`, `update` |
| **Expression:** `render_ui`, `image_generate`, `image_edit` | **Applications:** `browser_*`, `office_*`, `computer_*`, `environment_*` |
| **Gateway and MCP:** `tool_describe`, `tool_invoke`, MCP entrypoints and tools the MCP owner already declares | **Other:** `materials`, `research_search`, `settings_*`, `runtime_contract`, `extension_package` and other extension tools |

File writes and edits stay direct on purpose. The Bot keeps notes and schedule assets in its home directory, and small edits are its own work.

Constraints found in the code:

- **Freeze the selector with the launch.** The direct set is recomputed and compared against the frozen binding in several places:
  - `driver_context.rs` (both request paths);
  - `run_tools.rs`;
  - `child_capabilities.rs`;
  - `catalog_execution.rs`, `catalog_driver.rs`, `catalog_policy.rs`.

  All of them must derive the set from the same frozen input. `quick_retrieval_unavailable` in `LaunchSelectionMetadata` (`catalog_launch_content.rs`) is the precedent: a serde-defaulted field set at admission, so older launches keep their original disclosure on replay. A Bot field defaulting to absent keeps existing Bot Runs on `general` until their next admission.
- **Decide Bot ownership from the Catalog at admission.** Use `bot_for_thread` in `catalog_bot.rs`. Direct sessions and group Threads both qualify. A Bot's delegated children are ordinary Threads and keep their focus presentation.
- **Keep the Bot's `work_focus` as `general`.** `dispatch` without `workFocus` inherits the caller's focus, so children still start with the `general` presentation, not the Bot's.
- **Optional:** add `render_ui` to `related("dispatch")` only if it helps discovery in practice.

## 3. Group timeline: read-only interactive blocks

- Render `object`, `disclosure` and `tabs` blocks in Bot posts.
  - Provide the source context of the private group Thread, branch and Run that produced the reply. The delivery already records them.
  - Object refs then resolve against their real owner. File refs, for example, use the original call's Thread.
- Show `choice`, `input`, `form` and `embed` as readable text. Use `conversationUiText` in `application-client/src/conversation-content.ts`, the conversion that copy and export already use.
- User posts stay plain text, as in single conversations.
- Actions in group posts are a later step: compose, reference, send, and HTML works that call `compose` or `requestActions`. They need their own design for which composer they fill and who receives the message.

## 4. Docs

When this ships:

- **`docs/bot.md`:** update with the Bot's role and its default presentation.
- **`docs/interactive-content.md`:** add what renders in group timelines.
- **This file:** remove it, following the rule in `docs/README.md` that shipped designs live in Git history.

## Done looks like

- **Disclosure tests:**
  - Bot direct sessions and group Threads get the Bot set.
  - Ordinary Threads get the same set as today for each focus.
  - A replayed Bot launch without the new field still validates.
  - A Bot's child dispatched without `workFocus` gets `general`.
  - `tool_invoke` can still run a deferred tool such as `process_spawn` from a Bot conversation.
- **Real Host:** in a Bot conversation, compare a multi-step code task with small requests (read a file, check a task's status, rename a conversation). Record the models used and what each did. This is a qualitative check of the lean, not a pass/fail gate.
- **Embedding:** a Bot can embed a `render_ui` work created by its child. The embed sentence goes into the `render_ui` examples only if this holds.
- **Group timeline:**
  - object, disclosure and tabs render, and object links open their owners;
  - choices and forms read as text;
  - no raw `varin-ui` JSON appears.

## Out of scope

- Ordinary lead Agents and the shared kernel collaboration text.
- The settings page.
- The delegation model selector.
- Interactive actions in group chats.
