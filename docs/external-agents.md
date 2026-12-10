# External Agents

Varin connects to external CLI/SDK agents running on an execution Host — **Codex**, **Claude Code**, **Pi** (native adapters), and **ACP-compatible** programs (20 product profiles total; full catalog in [profiles.ts](../packages/web/application-host/lib/external-agents/profiles.ts)). External agents keep their own models, accounts, tools, and project configs; Varin provides the conversation UI, workspace binding, attachment delivery, and cross-agent delegation.

Each conversation has one Host-side owner for connection transitions. Authentication, disconnect, retirement
and idle reclamation reserve that conversation until the transition settles. The Catalog still owns durable
input and turn ordering. Host shutdown starts native termination, then joins accepted connection transitions
and live operations before releasing the Catalog.

## Discovery, Installation & Device Scope

- **Settings & Picker**: Settings lists detected/configured agents per connected Host (local or remote managed Host via Work Connections); "Add Agent" shows the full catalog plus custom ACP entries. The composer picker lists Varin, enabled configs, and auto-detected executables on the active execution Host without triggering model calls.
- **Installation and updates**. npm products install globally through the execution device's npm configuration. Updating an older Varin-private npm installation moves it to global npm. If either operation hits a permissions error, the user can choose a user-directory installation. Cursor and Antigravity keep the current and previous ACP archives in Varin's data directory. The device checks shortly after startup and then daily, keeping the last results across restarts. External Agents settings reuses recent results. Refresh Device checks again. The list offers compatible versions for the installed release channel. Updates, rollbacks and uninstall use the program's owning package manager. npm uninstall removes the terminal command too, and keeps configuration and conversation history.
- **Program discovery**. Varin looks for an explicit executable, then the Host's `PATH`, common user directories and known package entry points. It shows the installation source. Programs bundled with Codex Desktop or Claude Agent ACP are updated by the owning application. Varin offers a separate global npm installation for Codex and links to Claude Code's official installer. The conversation status shows sign-in instructions when an Agent requests them.
- **ACP / Gateway specifics**:
  - ACP file callbacks route through the executing Source's file owner (preserving root scope and version conflicts) and are advertised only when wired.
  - Hermes (`gateway attach --json`) and OpenClaw attach to existing shared gateways; one-time tickets are never persisted/logged and shared gateways stay outside the session's process tree.
  - Authentication always happens via the external program itself on the target Host; Varin never harvests or writes external credentials.

## Composer, Capabilities & Context Display

- **Lazy preparation**: Selecting an external backend and interacting with the composer prepares the connection from a Thread draft. The draft binds the harness configuration and the working directory on the selected execution Host. Pure chat uses a private working directory. The first accepted input publishes the same Thread in the conversation directory. Explicitly adopted native sessions and delegated work appear when created.
- **Capability cache**: An opened Thread uses its session settings and the selected Host's configuration catalogue. An imported Thread can show cached options immediately and fills in session-specific values in the background. Without a cache it loads options from the original Agent on open. Reading options resumes the existing session without sending a turn.
- **Per-turn overrides**: The model menu groups models by provider and shows each model's thinking levels and reported parameters. A separate button opens each available work mode or permission selector. Changes apply to the next turn. The model menu can restore the current session choices together. Slash commands from the backend insert into the draft.
- **Context & usage**: Context window occupancy (`usage_update`, Codex window usage, Claude/Pi reports) displays when reported, marked as last-recorded on history reopen. Billing usage stays separate from window occupancy.
- **Next-step suggestions**: The Varin next-step switch also controls native Codex and Claude Code suggestions. Pi, ACP and Codex versions without the prediction method use the configured Varin suggestion model. Suggestions follow Varin turns and expire when a new input is queued or the conversation advances.
- **Sign-in**: The settings detail shows a verified live connection or an observed authentication requirement for that executable on the selected execution Host. Without either observation, it shows an unverified state and the program's sign-in instructions. The settings panel leaves the program's session lifecycle independent.

## Reading and Working in an External Conversation

- **Attention**. A completed turn with a visible reply, an unexpected failure or interruption, and a pending approval or question can send notifications through the Host's normal channels. The notification uses the conversation title and opens that conversation. A user stop preserves the interrupted outcome for review and leaves the attention cursor alone. Moving to the latest visible output acknowledges sidebar activity.
- **Tools and approvals**. Adapters retain protocol facts and original tool arguments and results. The conversation uses the shared timeline, work rail and tool cards. Harness observations are translated into the timeline's history format, and approval previews use the same tool cards. File summaries use the available diff evidence. An overwrite with an unknown before-image carries partial line counts.
- **Long conversations**. The timeline fetches earlier messages as you scroll toward the top and keeps your reading position. If a page cannot load, retry from the timeline. The turn navigator is available on wide layouts. A reply can be copied, quoted into the draft, or brought into a new conversation with a reference to its source. Native forks depend on the original Agent's capabilities.
- **Edit a sent message**. The message menu opens an editable draft with its attachments. Saving and resending replaces that part of the conversation in the same Varin Thread and keeps the current workspace files. Codex can revert a supported native thread. Claude Code and Pi use their native history-copy operations, and ACP needs a confirmed fork checkpoint. An interrupted Codex edit can be retried on the same message to reconcile the original conversation.
- **Commands**. `/export` streams Markdown or JSON with optional tools and attachments. `/contact` opens a separate draft for a recipient selected in the shared searchable picker. `/handoff` uses the shared form for history, attachments and drafting assistance. A new task starts from the original working directory and keeps its project placement by default. A different project can be selected explicitly. Varin tasks use the selected model and work mode, and external executors use shared workspace access. `/bot` carries a readable reference to the original external conversation and quotes any selected passage. `/remember` saves to personalization, shared memory, or an available Bot's memory. `/schedule` sets up a follow-up or event arrangement under a selected Bot.

Starting a conversation from the composer or joining a native session from the browser creates a bound Thread. Its queue, Run supervisor, Operation and Wait records drive the same controls as other conversations. Approvals expose the harness's exact choices and structured questions retain their field values. Steering a queued message uses the harness capability and records delivery on the active Run. The Host writes normalized tool calls and results to Thread history and attributes reported usage to the Run.

The Catalog converts saved conversations and delegations in place. History, attachments, original session bindings, execution references, waits, and follow-up receipts move into Thread records. The Catalog removes the old tables and advances its format in the same transaction. An in-flight file exchange keeps its original Operation and journal. Thread retirement releases its retained transport and private workspace. A request that never reached its original executor enters the Thread queue. A passive message waits for the next input. An unconfirmed delivery shows **Check original session** in the message history.

When the original workspace baseline is unavailable, the child still retains its history and execution state. Its file result explains why change comparison and file retrieval are unavailable.

When a handoff shares the original conversation's private working directory, that conversation still owns the directory's lifetime.

## Scan, Continue, or Copy Native Sessions

Open **Scan external conversations** in the sidebar's new-conversation menu or in
External Agents settings. **Continue an existing session** in the composer and
the action on an individual Agent's settings page open the same view with that
Agent selected. Choose an execution device and an Agent, or choose **All Agents**,
then press **Scan**. The Agent picker shows scan status and controls which results are visible.
Scanning all Agents runs them in parallel. A rescan keeps the previous results visible until
replacement results arrive. Use the search, date, and current project filters to narrow the list.
Results are grouped by working directory and show the matching Varin project where one exists.

Codex reads through App Server, Claude Code uses the Agent SDK history API, and
Pi reads its configured JSONL session directory. Pi indexes the recorded active
branch with entry IDs and byte offsets. It loads bodies for the requested range
and verifies that the file stayed unchanged during the read. OpenCode and other
ACP Agents publish listing, preview and continuation capabilities independently.
Discovery runs on the selected device and applies the directories granted on
that device. Sessions without
continuation support are counted per Agent.

Continuing a session retains the original native thread ID and work directory.
Select several rows and choose **Add selected** to place them in their projects
using their native titles. Progress combines the history reading and writing stages, weighted by
record size where available. Each session commits its settled history and binding together and
appears as an idle Thread. **Stop** finishes the current session and leaves the remaining rows selected.
Clicking a row selects it. Use **Continue** to add and open a session, **Open** to open a joined
session, or **Retry** after a failed join. The row actions are in the overflow menu on touch screens.
Previously deleted sessions require confirmation before creating a new Varin
conversation. Deleting a Varin entry leaves the original native session with
its Agent. History on another execution Host has a separate identity even when
the native ID and directory strings match.

When a saved conversation is reopened, the history reader synchronizes settled
turns from the original session. **Check original session** reconciles a dispatched Run when the original
session exposes the matching settled turn and its saved observations match the
Thread's recorded prefix. Varin appends the missing result and releases the queue
once it has that evidence. An unresolved dispatch stays in review.

**Copy as new conversation** uses the Agent's native fork support. The copy
uses the original work location and gets its own native session identity.
Retrying the same copy request reuses its saved receipt. Conversation titles
remain editable in Varin.
The composer can continue a Codex or Claude Code session in the terminal or
open a copy there. The session runs locally or in the original live directory
on its managed execution Host. Varin closes its chat connection before starting
the Agent's resume command. The terminal owner confirms exit and releases its
writer before chat can reconnect and read newly recorded history.

## Execution, Persistence & Stopping

- **Owners**. The Host's [harness service](../packages/web/application-host/lib/external-agents/service.ts) runs the protocol adapters. The [Rust Catalog](../kernel/crates/varin-runtime/src/catalog_harness_threads.rs) owns bound Threads and their execution receipts.
- **Adapter contracts**:
  - **Codex**: `app-server`, matching connection/thread/turn/interaction IDs; supports native `turn/steer` (pinned by `expectedTurnId`).
  - **Claude Code**: Official Agent SDK via Rust-tracked bridge process; requires native `user_message_uuid` + tool-use correlation; uncorrelatable output never merges into the active turn.
  - **Pi**: Independent RPC process (`>=1.5.0 <2.0.0`); final settlement via `agent_settled`.
  - **ACP**: Capability-negotiated (`promptCapabilities.image`, `sessionCapabilities.resume` / `loadSession`, standard options).
- **Durability & recovery**. Inputs are admitted before delivery. The queue lets you edit or withdraw them before dispatch. Startup recovers admitted Runs that have yet to reach their harness. A dispatched Run uses the original session review described above.
- **Stop vs Force Stop**: Normal stop revokes pending prompts, sends protocol cancel, and waits for confirmation. **Force Stop** terminates the Rust-tracked process tree and marks the turn interrupted/unconfirmed without claiming rollback.
- **Connection status**: Below the composer, the workspace label shows the execution device and the native session's fixed working directory. The status shows whether the Agent is connected, sleeping, disconnected, connecting, or failed to connect. Open it for details and a reconnect action. An Agent exit and an execution device disconnect have different reasons. Reconnecting during a turn interrupts that turn.
- **Context occupancy**: The conversation header shows the Agent's current token count and its share of the context window when the Agent reports the size. The latest recorded turn measurement remains visible after the connection sleeps or the conversation reopens.
- **Idle sleep**: The execution Host controls the idle duration in External Agents settings. The default is 30 minutes. Active turns, pending questions and permissions, reported background work and sessions the Agent cannot resume stay connected. Viewing a conversation leaves its idle timer alone. Sleep releases process memory and retains the original session. Focusing the composer or sending a message resumes it. After a failed connection, use Reconnect or send the next message to try again. Choose Never for an Agent that works between turns without reporting its activity.
- **Waiting for a program update**. While an update holds the program for replacement, new connections show the program and wait for the update to finish. Users who manage that device can cancel the update from the connection status while cancellation is available.

## Delegation, Cross-Session Messaging & Steering

- **Free dispatch**: `dispatch` accepts `executor` aliases (e.g. `"codex"`) or `exec:` refs from `executors` (`list`/`inspect`/`detect`) without requiring a preset. `executorOptions` passes explicit `model`/`thinking`/`mode`/`config` (precedence: call → preset → config default → CLI default).
- **Host matching**: File source and executor must reside on the same execution Host. Dispatch by a concrete executor reference without a project prepares its own directory on the target. A managed target uses its configured default root, its sole allowed root, or its private Agent storage when the connection grants unrestricted directory access.
- **Native discovery**: A Bot uses `external_sessions` with an executor from `executors` to list, read, adopt or copy a saved session. Adopt and copy return the normal conversation ID for `send` and `read_thread`.
- **Cross-session access**: `threads` and `read_thread` read conversation history without reconnecting the CLI. `send` accepts the Thread ID or Agent short code. `inform` leaves context for the next input, and `request` asks the recipient to act. `wait_child` waits for the report of a particular delegated execution.
- **Child queue**: Messages queued from an active child composer start another execution of that child Thread after the previous report and workspace result settle. The queue keeps the message and the selected harness options together.
- **In-turn steering status**:
  - **Codex**: Live `turn/steer` wired; tracks durable admission → dispatching → native append (`consumedByTurnId`).
  - **ACP**: A native session that advertises the steering extension can accept the supplement. An explicit instruction to prompt separately returns the input to the queue. Ambiguous delivery remains available for review.
  - **Pi / Claude Code**: Next-turn queue in product UI.
- **Bot schedules & events**: Bot event watches and source-object links can target a harness-bound Thread. An activating event asks its harness to run, and a passive event leaves context for its next input.

## Attachments, Sources & Current Limits

- **Attachments**: Prepared and durably retained before admission. Supported images use native image blocks; other files materialize read-only paths on the execution Host (or ACP `resource_link`). Missing capability fails explicitly without fabricating text summaries.
- **Sources & code exchange**: Default is shared live directory. `isolated_write` uses Native Workspace fork/mount + three-way Integration merge (`read_only` sandbox is not claimed for external CLIs and rejects before dispatch).
- **Current limits**: ACP transcript replay has its own history segments because the protocol does not provide portable turn identities for those updates. The [external Agent design](design/external-agent-integration.md) tracks the remaining session controls and conversation/file recovery work.
- **External output**: Codex patches and ACP before/after file changes use the same file preview as native conversations. Structured plans use the shared checklist. Codex commands display their native exit code, and ACP resources keep their media type and recorded file location. Conversation file links open against the session's recorded work location.
- **Native activity**: The work overview shows Codex child-agent relationships and Claude Code task activity reported by the current connection, including activity that continues after a reply. Codex history also shows child-agent results attached to its recorded tool calls. Entries retain their native identities.
- **Brand identity**: `HarnessIcon` resolves by Catalog `configurationId` + `harness` (never title/avatar guessing). Assets in [harness-logos](../packages/ui/src/assets/harness-logos/README.md).
