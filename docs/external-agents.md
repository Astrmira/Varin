# External Agents

Varin connects to external CLI/SDK agents running on an execution Host — **Codex**, **Claude Code**, **Pi** (native adapters), and **ACP-compatible** programs (20 product profiles total; full catalog in [profiles.ts](../packages/web/application-host/lib/external-agents/profiles.ts)). External agents keep their own models, accounts, tools, and project configs; Varin provides the conversation UI, workspace binding, attachment delivery, and cross-agent delegation.

Each conversation has one Host-side owner for connection transitions. Authentication, disconnect, retirement
and idle reclamation reserve that conversation until the transition settles. The Catalog still owns durable
input and turn ordering. Host shutdown starts native termination, then joins accepted connection transitions
and live operations before releasing the Catalog.

## Discovery, Installation & Device Scope

- **Settings & Picker**: Settings lists detected/configured agents per connected Host (local or remote managed Host via Work Connections); "Add Agent" shows the full catalog plus custom ACP entries. The composer picker lists Varin, enabled configs, and auto-detected executables on the active execution Host without triggering model calls.
- **Managed installs**: npm-distributed products install into the target Host's private data dir (using its existing Node/npm/registry); Cursor and Antigravity fetch official ACP distribution bundles. Installs stage into an isolated dir and atomically swap Catalog launch config on success; running/undrained processes pin their program dir against uninstall. Uninstalling removes only Varin-managed binaries, preserving user configs and history.
- **Program discovery**. Varin uses the configured path or checks the execution Host's `PATH`, followed by common user bin directories, package-manager launchers, and the declared npm entry of a known profile. Codex can use the CLI installed by Codex Desktop on Windows. Claude Code can use the platform CLI installed with the user's `claude-agent-acp` package. `.cmd` and `.bat` scripts keep their argument boundaries through the native process owner.
- **ACP / Gateway specifics**:
  - ACP file callbacks route through the executing Source's file owner (preserving root scope and version conflicts) and are advertised only when wired.
  - Hermes (`gateway attach --json`) and OpenClaw attach to existing shared gateways; one-time tickets are never persisted/logged and shared gateways stay outside the session's process tree.
  - Authentication always happens via the external program itself on the target Host; Varin never harvests or writes external credentials.

## Composer, Capabilities & Context Display

- **Lazy preparation**: Selecting an external backend and focusing/typing or opening its model/mode menus prepares the connection (pure chat uses a private Host working dir; workspace chat uses the selected Host/dir). Opening a default draft without interaction does not spawn a process. The first accepted input publishes the draft in the conversation directory and locks the backend. Explicitly adopted native sessions and delegated work appear when created.
- **Capability cache**: Host caches real model/thinking/mode catalogs per launch config + version for display during preparation, then validates once live; stale cached choices are cleared rather than assumed sendable. Codex/Pi support metadata refresh without restart; Claude requires reconnect.
- **Per-turn overrides**: Model, thinking, mode, and Codex native permission shield choices are durably admitted with the next input and recorded on each reply header. Slash commands from the backend insert into the draft only (never auto-execute).
- **Context & usage**: Context window occupancy (`usage_update`, Codex window usage, Claude/Pi reports) displays when reported, marked as last-recorded on history reopen. Billing usage stays separate from window occupancy.
- **Manual compaction**: A Codex conversation can start compaction from the composer command menu. The control has its own receipt and progress comes from the native compaction item and its final turn.
- **Goals**: The Codex goal command reads the native objective, status, and token budget. Setting and clearing use separate operation receipts.
- **Sign-in**: The settings detail shows a verified live connection or an observed authentication requirement for that executable on the selected execution Host. Without either observation, it shows an unverified state and the program's sign-in instructions. The settings panel leaves the program's session lifecycle independent.

## Reading and Working in an External Conversation

- **Attention**. A completed turn with a visible reply, an unexpected failure or interruption, and a pending approval or question can send notifications through the Host's normal channels. The notification uses the conversation title and opens that conversation. A user stop preserves the interrupted outcome for review and leaves the attention cursor alone. Moving to the latest visible output acknowledges sidebar activity.
- **Tools and approvals**. Adapters retain protocol facts and original tool arguments and results. The timeline, export and approval preview use one read projection to interpret each harness's tools. File summaries use the available diff evidence. An overwrite with an unknown before-image carries partial line counts.
- **Long conversations**. The timeline fetches earlier messages as you scroll toward the top and keeps your reading position. If a page cannot load, retry from the timeline. The turn navigator is available on wide layouts. A reply can be copied, quoted into the draft, or brought into a new conversation with a reference to its source. Native forks depend on the original Agent's capabilities.
- **Commands**. `/export` streams Markdown or JSON with optional tools and attachments. `/contact` opens a separate draft for a recipient selected in the shared searchable picker. `/handoff` uses the shared form for history, attachments and drafting assistance. A new task starts from the original working directory and keeps its project placement by default. A different project can be selected explicitly. Varin tasks use the selected model and work mode, and external executors use shared workspace access. `/bot` carries a readable reference to the original external conversation and quotes any selected passage. `/remember` saves to personalization, shared memory, or an available Bot's memory. `/schedule` sets up a follow-up or event arrangement under a selected Bot.

When a handoff shares the original conversation's private working directory, that conversation still owns the directory's lifetime.

## Scan, Continue, or Copy Native Sessions

Open **Scan external conversations** in the sidebar's new-conversation menu or in
External Agents settings. **Continue an existing session** in the composer and
the action on an individual Agent's settings page open the same view with that
Agent selected. Choose an execution device, then filter by Agent, date, or search.
Scanning reports progress for each Agent and can be cancelled. Results are
grouped by working directory and show the matching Varin project where one exists.

Codex reads through App Server, Claude Code uses the Agent SDK history API, and
Pi reads its configured JSONL session directory. Pi indexes the recorded active
branch with entry IDs and byte offsets. It loads bodies for the requested page
and verifies that the file stayed unchanged during the read. OpenCode and other
ACP Agents publish listing, preview and continuation capabilities independently.
Discovery runs on the selected device and applies the directories granted on
that device. Sessions without
continuation support are counted per Agent.

Continuing a session retains the original native thread ID and work directory.
Select several rows and choose **Add selected** to place them in their projects
using their native titles. Each row has its own result and retry key. Batch add
loads the first history page for each session and leaves conversations idle.
Selecting a joined session opens its existing Varin conversation. Selecting an
unjoined session opens a preview, where **Continue** adds and opens it.
Previously deleted sessions require confirmation before creating a new Varin
conversation. Deleting a Varin entry leaves the original native session with
its Agent. History on another execution Host has a separate identity even when
the native ID and directory strings match. Older pages are available from the
conversation's history control.

Scanning is manual. When an idle Codex or Claude Code conversation is reopened, Varin reads
forward from the last known native turn without keeping a prompt connection
open. Reconnecting for execution uses the same history reconciliation. Codex
can settle an interrupted turn when its original native
history contains a final result. Claude Code's saved messages can fill in
recorded content while the execution remains interrupted. History observations
leave task reports and billing attached to the original accepted executions.
If the original Codex process stops during a live turn without a final reply,
Varin reports the interruption after the process owner confirms exit.

Version-compatible Codex and Claude Code sessions can be copied through their
native APIs. The copy uses the original work location and gets its own native
session identity. When the native history supplies a checkpoint, a copy can
start from that reply. Retrying the same copy request reuses its saved receipt.
An ACP Agent that advertises listing, native fork, and continuation can also
copy a whole session through the same operation receipt. Forking from a reply
requires the Agent to announce that reply's fork cursor during history replay.
Varin verifies the same transcript boundary and cursor capability before
requesting the copy.
The browser can also rename the original Codex or Claude Code session. Varin
reads the native title back after changing it. Product conversation titles
remain editable in Varin.
The composer can continue a Codex or Claude Code session in the terminal or
open a copy there. The session runs locally or in the original live directory
on its managed execution Host. Varin closes its chat connection before starting
the Agent's resume command. The terminal owner confirms exit and releases its
writer before chat can reconnect and read newly recorded history.

## Execution, Persistence & Stopping

- **Owners**: [application-client/src/external-agents.ts](../packages/application-client/src/external-agents.ts) (client API) · `packages/web/application-host/lib/external-agents/` (protocol adapters & lifecycle) · Rust Catalog `external_*` tables + ContentStore (bindings, inputs, turns, delegation — never fake native Threads/Runs).
- **Adapter contracts**:
  - **Codex**: `app-server`, matching connection/thread/turn/interaction IDs; supports native `turn/steer` (pinned by `expectedTurnId`).
  - **Claude Code**: Official Agent SDK via Rust-tracked bridge process; requires native `user_message_uuid` + tool-use correlation; uncorrelatable output never merges into the active turn.
  - **Pi**: Independent RPC process (`>=1.5.0 <2.0.0`); final settlement via `agent_settled`.
  - **ACP**: Capability-negotiated (`promptCapabilities.image`, `sessionCapabilities.resume` / `loadSession`, standard options).
- **Durability & Recovery**: Inputs are durably admitted before delivery (idempotent by request key). The queue lets you edit text and attachments or withdraw before dispatch; the original request receipt still identifies the same input. After crash/disconnect, **Reconnect** restores observation/session while **Continue** explicitly acknowledges the interrupted result and advances queued inputs.
- **Stop vs Force Stop**: Normal stop revokes pending prompts, sends protocol cancel, and waits for confirmation. **Force Stop** terminates the Rust-tracked process tree and marks the turn interrupted/unconfirmed without claiming rollback.
- **Observation**: Authenticated SSE over the shared observation mux; snapshots on connect/resync, deltas in-memory, persisted at item/turn/disconnect boundaries.
- **Idle reclamation**: With zero active observers, idle prepared sessions reclaim after ~5 min and started sessions after ~15 min (blocked by active turns, pending interactions, queues, or reported background subtasks; skipped if backend lacks native resume). Reclamation stops only the process, preserving bindings and history.

## Delegation, Cross-Session Messaging & Steering

- **Free dispatch**: `dispatch` accepts `executor` aliases (e.g. `"codex"`) or `exec:` refs from `executors` (`list`/`inspect`/`detect`) without requiring a preset. `executorOptions` passes explicit `model`/`thinking`/`mode`/`config` (precedence: call → preset → config default → CLI default).
- **Host matching**: File source and executor must reside on the same execution Host. Dispatch by a concrete executor reference without a project prepares its own directory on the target. A managed target uses its configured default root, its sole allowed root, or its private Agent storage when the connection grants unrestricted directory access.
- **Native discovery**: A Bot uses `external_sessions` with an executor from `executors` to list, read, adopt or copy a saved session. Adopt and copy return the normal conversation ID for `send` and `read_thread`.
- **Cross-session access**: `threads` and `read_thread` read Catalog-persisted turns/items/attachments without reconnecting the CLI. `send` accepts any accessible external conversation ID (`inform` queues passively; `request` steers an active Codex turn or queues next turn; `wait` awaits that turn's report without gaining cancel authority over the whole session).
- **In-turn steering status**:
  - **Codex**: Live `turn/steer` wired; tracks durable admission → dispatching → native append (`consumedByTurnId`).
  - **ACP**: A native session that advertises the steering extension can accept the supplement. An explicit instruction to prompt separately returns the input to the queue. Ambiguous delivery remains available for review.
  - **Pi / Claude Code**: Next-turn queue in product UI.
- **Bot schedules & events**: Bot event watches and source-object links can target an existing external conversation (active events create durable external turns; passive events attach as `awaiting_input` on next real turn).

## Attachments, Sources & Current Limits

- **Attachments**: Prepared and durably retained before admission. Supported images use native image blocks; other files materialize read-only paths on the execution Host (or ACP `resource_link`). Missing capability fails explicitly without fabricating text summaries.
- **Sources & code exchange**: Default is shared live directory. `isolated_write` uses Native Workspace fork/mount + three-way Integration merge (`read_only` sandbox is not claimed for external CLIs and rejects before dispatch).
- **Current limits**: ACP transcript replay has its own history segments because the protocol does not provide portable turn identities for those updates. The [external Agent design](design/external-agent-integration.md) tracks the remaining session controls and conversation/file recovery work.
- **External output**: Codex patches and ACP before/after file changes use the same file preview as native conversations. Structured plans use the shared checklist. Codex commands display their native exit code, and ACP resources keep their media type and recorded file location. Conversation file links open against the session's recorded work location.
- **Native activity**: The work overview shows Codex child-agent relationships and Claude Code task activity reported by the current connection, including activity that continues after a reply. Codex history also shows child-agent results attached to its recorded tool calls. Entries retain their native identities.
- **Brand identity**: `HarnessIcon` resolves by Catalog `configurationId` + `harness` (never title/avatar guessing). Assets in [harness-logos](../packages/ui/src/assets/harness-logos/README.md).

Explicit live capability refresh, continuation acknowledgement, and a managed
attachment capture hold the existing native connection until the operation
returns. The idle sweep cannot retire a connection during one of those uses;
after settlement the normal warm window starts again. This does not make
cached history or settings reads acquire an external adapter.
