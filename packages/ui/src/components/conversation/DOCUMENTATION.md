# Conversation presentation

The dialogue projection keeps assistant text in order and puts tool calls on a work rail. A running section opens by default and folds once it settles. Timing uses the last known tool receipt or the start of the next generation after the tools. The completed display also retains the time already shown in a live section. Adjacent successful file reads, listings, and searches share a disclosure, and a missing file stays visible as its own result. A tool's original call still owns its receipt, quote, and navigation target.

`WorkProcessParts.tsx` provides the heading, rail row, details panel, and standalone card. Tool renderers supply summaries and structured bodies. Original inputs and outputs mount when the invocation details action opens. Workbench extension renderers receive their existing slot props and render inside the same details panel.

Dispatches, questions, permissions, interactive views, deliveries, reminders, and failures use standalone cards. A rail row can locate its card, including the latest revision of an interactive view. Jumps use the timeline's virtualized source navigation if the target has not mounted. Question drafts and permission responses use the existing Thread controls.

The dispatch card header uses the dispatcher's avatar. Each task row uses the assigned Agent's avatar. Direct Bot conversations use the Bot appearance, while Agents use their saved thread avatars.

Reminder cards and arrangement views use the Catalog lifecycle. A delivered one-time arrangement is shown as ended, and the available actions follow that lifecycle.

File previews use the existing paced diff. The writing card occupies the step while it is active, and a folded section keeps it visible in its tray. Successfully changed files are summarized after the reply. Creations with a known absent target count each written line as an addition. Where a before image cannot be established, the summary labels its line counts as partial. File recovery uses the existing point and source controls.

Quote and more actions are visible with pointer hover, keyboard focus, and touch. The conversation context menu retains quoting and attachment actions. LegendList measures expansion changes while the work heading preserves the current scroll mode. Ongoing output and elapsed timers update their own views. A `process_spawn` that waits inside its tool call receives its output with the result. The separate terminal view attaches to an admitted PTY operation. Animations respect the app and system motion preferences.

Native and external timelines share the context menu and its Markdown, image, attachment, and reply actions. The menu freezes the clicked content and its source before dispatch. External quotes retain the original conversation, turn and item IDs. Opening a new discussion uses the quoted reply, and copying the original session uses a checkpoint only when the harness supports it. Native recovery and memory-block actions require a native conversation.

External conversations render their original turn and history identities in LegendList. Tools use the shared work row, terminal, read groups, result preview, and file diff components. The interaction card uses the same choice fields for approval and questions. External replies can be quoted with their retained conversation reference. The latest visible activity acknowledges its Catalog read cursor, and the sidebar reflects unacknowledged replies and pending decisions.

Both timelines prefetch history near the start of the viewport and expose a retry when a page fails. External history uses its own cursor and keeps the visible rows anchored when a page is prepended.
