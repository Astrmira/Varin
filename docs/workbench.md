# Workbench, Documents & Presentation

The workbench is a replaceable UI layer over shared client kernels and Host services. Swapping a shell, editor, or theme never creates a second backend or expands renderer privileges. See [packages/ui/DOCUMENTATION.md](../packages/ui/DOCUMENTATION.md) for component-level details and [interactive-content.md](interactive-content.md) for chat widgets and quoting.

## Responsibility Map

| Owner | Responsibility |
| --- | --- |
| Application Host | Workspace admission, disk documents, file watch, recovery journals, profiles, extension catalog & privileged services |
| `@varin/application-client` | Framework-neutral `RuntimeAPIs`, DTOs, typed failures, observation mux |
| Document Registry | Live text buffers, `baseRevision` / `localEditRevision`, dirty/save/conflict & draft recovery |
| Editor Workbench Kernel | Editor groups, tabs, provider resolution, view identity & layout snapshots |
| Editor adapters | Monaco (desktop/web) & CodeMirror (mobile/embedded) model/view projections |
| Shell contribution | Layout, chrome & short-lived UI state |
| Runtime / domain owners | Conversations, execution, terminals, Git, LSP, debug, tests & resources |

## Profiles, Shells & Visual Transitions

- **Official profile IDs** (ordinary built-in extensions, replaceable/disableable): `varin.bot` (Varin), `default` (Workbench), `varin.ide` (IDE). A fixed Recovery Shell renders if the active shell fails to boot.
- **Orthogonal concepts**: Shell selection is user/application-level; project/conversation navigation never switches shells; switching shells never alters an admitted Run's backend, work focus, model, or source.
- **Extension owner**: A browser uses its serving Application Host. Desktop with an embedded Host uses that Host for extensions. Varin Light, desktop without a local Host, and native mobile use the selected connection for the extension catalog, workbench profiles, and plugin center. That connection can use HTTP or a relay tunnel. Switching the connection retires in-flight extension observations and results from the previous Host.
- **Storage & transactions**: [WorkbenchProfileStore](../packages/extension-host/src/workbench-profile-store.ts) persists profiles revisionally (corrupt docs surface diagnostics rather than overwriting with defaults). [workbench-shell-transition.ts](../packages/ui/src/lib/extensions/workbench-shell-transition.ts) prepares candidate shells in-place before committing selection; [profile-transition.ts](../packages/ui/src/lib/workbench/profile-transition.ts) coordinates `transition-scene` cover/covered/reveal phases with core fallback and reduced-motion support.
- **Mobile connection handoff**: The desktop startup scene also covers the mobile workspace while it opens. The camera frames the cube and its floor together based on the viewport's shorter edge, so rotating the device keeps their scale. The reveal waits for the selected shell or its recovery screen to paint. Reconnecting to the same device preserves the existing connection status flow.
- **Desktop companion preferences**: Managed under Settings → Preferences → Companion; downloads assets on-demand verified by pinned commit/digest ([packages/electron/README.md](../packages/electron/README.md#optional-desktop-companions)). Sleeping the companion closes only the pet window, never stopping Bots or tasks.

## Chat Reading, Composer & User Intervention

- **Reading modes**: Chronological, Conversation-first (default), and Answer-focused. Prose forms reading boundaries; ordinary tools/thinking fold into expandable activity rows while delegated agents, questions, and interactive artifacts stay visible.
- **Tool cards**: `ChatTimelineEntries` honors extension renderers first, then purpose-specific built-in cards (`ChatDelegation`, `ChatExploreCard`, `ChatFileChangePreview`, `ChatProcessTool`, etc.), keeping raw JSON fallback for unknown tools. Expanding/navigating never re-executes tools.
- **Next-step suggestion**: Optional Host-owned auxiliary draft (`useThreadNextStep`) bound to `(Host, Thread, branch, Run, head)`. Renders as CodeMirror ghost text (Tab inserts into draft; Enter sends normally; never enters draft until accepted).
- **Questions & approvals**: Multi-question forms submit atomically on one Operation with drafts isolated per `(Host, Thread, branch, Operation)`. Permission prompts support Allow once / Allow always (persisted rule for extension/MCP tools) / Deny; optional Smart Approval evaluates unmatched extension/MCP calls with tool metadata only (raw values stay on Host).
- **Context panel**: Visualizes model window breakdown (system, user, assistant, tools, MCP, active summary, reserve) computed by Rust from persisted request snapshots + tokenizers, alongside background compaction status and manual trigger/apply/cancel.
- **Composer features**:
  - `/` triggers registered Workbench/skill/harness commands (Tab completes; Enter executes only when entire input is a registered command).
  - `@` attaches files, dirs, attachments, and family tasks scoped to the active Thread's Source.
  - `[Quote N]` / `[Image N]` atomic draggable markers (see [interactive-content.md](interactive-content.md#user-quoting-and-draggable-composer-markers)).
  - **Image annotation**: Shared viewer/editor supporting arrows, shapes, brush, text, numbered callouts, and opaque redaction; composites at original resolution on send/download (redaction burns pixels without attaching raw originals).
  - **Thinking level slider**: Native, single-recipient Bot group, and external-agent composers open a popover slider (`ThinkingSlider`) whenever the active model exposes multiple thinking choices (2–7 stops, switch, budget with token readout, or external harness names; single-value models stay static and Settings keeps dropdowns). Switching models retains an exact stop or maps by relative rank among active thinking levels (`remapThinkingLevel`) without turning thinking on or off.
  - **Inline images**: Adjacent markdown images group responsively; local files serve via `/api/fs/raw` with Host-generated previews; remote URLs load directly in the browser.

## Text Documents, Buffers & Editors

- **Single text path**: `DocumentsAPI` owns text reads/writes; `FilesAPI` owns browsing/binary/CRUD; `WorkspaceAPI` owns projects/trees/Git/upload. Production disk writes always go through Rust file-resource owners via [Host Documents](../packages/web/application-host/lib/documents/DOCUMENTATION.md).
- **Document Registry** ([packages/ui/src/lib/documents/DOCUMENTATION.md](../packages/ui/src/lib/documents/DOCUMENTATION.md)): Per-document external store (high-frequency text stays out of broad Zustand state/localStorage). Normalizes live buffers to LF while preserving disk encoding, BOM, and original EOL. Enforces stale-load fencing, dirty-save isolation, conflict candidates (ancestor + buffer + disk), and workspace-edit transactions (`prepareWorkspaceEdit` with Host recovery barriers and conditional undo).
- **Editor engines**:
  - Desktop/Web: Lazy-loaded [Monaco](../packages/ui/src/lib/monaco/DOCUMENTATION.md) (one model per document instance, shared undo across split views; built-in semantic workers do not duplicate Host LSP).
  - Mobile & small embeds: [CodeMirror](../packages/ui/src/lib/codemirror/DOCUMENTATION.md) (official IDE does not target mobile).
  - [Agent/editor bridge](../packages/ui/src/lib/agent-editor/DOCUMENTATION.md): Captures selections/diffs/diagnostics from visible views only; accepted agent patches land as dirty buffers requiring explicit save.
- **Provider resolution**: Enabled declarations → explicit association → filename/language + priority → text fallback (pinned providers like Git diff/browser never become default).
- **File navigation**: Filename search and file-tree caches belong to the active Host session. The file tree retains expanded directories when its panel is reopened within that session. A project file operation keeps the original connection across paginated reads and stops when the connection retires.
- **IDE layout**: Saves are serialized per workspace and use the last acknowledged revision. A failed save keeps the pending layout available to retry on the original Host or discard explicitly. File-tree expansion is stored by Host and workspace identity on the device. Editor models and the Problems panel read diagnostics from the same workspace connection.
- **Terminals**: Tabs, buffers, streams, input confirmations, and reconnect timers belong to the active Host session. The device saves ordinary tab layout by connection. An attached job retains its original Host process identity. Managed terminal restart uses the same connection to close the original terminal and request its successor.

## Office Documents

The workbench and Thread materials open Office files in a structured reader with an optional rendered
preview. Users can quote a Word selection across paragraphs or quote worksheet cells to the connected
conversation. In Excel, drag to select a rectangle, extend it with Shift and the arrow keys, or enter
its address. The resulting citation opens the retained revision at the same worksheet and range.

Agents use `document_read` for content and `office_write` for new documents, template-based copies,
and edits. `office_export` converts an existing source or recalculates a workbook, and
`office_environment` reports the available engines and script libraries. For manual editing, the
reader can open the original file in an external Office application. On supported desktops the
[live Office bridge](../packages/computer-driver/README.md) can work with documents already open in
the application, with saving as a separate operation.

An applied Office write appears in the turn's changed files through its file receipt. Links on the
Office tool card open the document at the changed object and highlight affected objects. Recovery
compares the recorded versions by object and can render both versions on demand to locate changed
pages. Restoring an Office file uses the same [affected-file recovery](resources.md#affected-file-recovery)
as other files. See the [Office format owner](../packages/web/application-host/lib/office/DOCUMENTATION.md)
for edit operations, format boundaries, and engine selection.

## Conversation Continuity & Shared Navigation

- **Projection & drafts**: `ThreadProjection` + `ThreadsAPI` project Catalog truth without a second state store; drafts isolate by `(Host, Thread, branch)`. Uncertain submissions freeze `(requestKey, body, attachments, config)` for idempotent retry.
- **External drafts** share the same attachment, quote and image preparation before first and subsequent sends. The external conversation owns its delivery mode and acknowledges the captured draft after receiving the result.
- **Session tree**: Renders branch topology from `runtime.thread.tree` and loads turn previews on demand. "Continue from here" forks a branch. "Rewind to here" restores the selected branch in place. Recovery from a message or the tree shows progress, retry and undo alongside the composer. The file review still opens when the recovery preference or file conflicts require it.
- **Sending a message**: A local preview paints immediately at the conversation's end. Native history replaces it at admission. The visible message animates from the composer. When the end is already visible, scrolling only advances enough to leave reading space above the composer. Sending while reading older history keeps that reading position.
- **Shared conversation organization**: Mixed nested Projects + Folders stored in Catalog per principal, shared across Workbench, IDE, and Varin (each shell keeps its own layout/collapse prefs). Workbench/IDE show ordinary conversations + all delegated tasks; Bot direct conversations stay in Varin mode. Moving containers never moves files on disk or changes a task's Source/delegation tree.

## Settings, Projects, Usage & Storage

Git status, pull request status and pull request details are cached by the selected Host session. Mutations expire the original repository's results, including reads still in flight. One branch monitor schedules status and visible check details. It releases timers, queued reads and cached results when its session retires. Explicitly routed project operations use the target connection's transport.

Computer work activity and control decisions share one observer per work item and Host session. Switching Hosts closes those subscriptions and aborts the old reads immediately. A stop already sent keeps its original execution identity.

- **Settings surface**: Full-canvas overlay under desktop titlebar keeping chat/editors mounted. Organized into Preferences, Models, Agents, Capabilities, Projects, Devices & Network, and Data. Backed by [settings-catalog.ts](../packages/application-client/src/settings-catalog.ts) + [settings-service.ts](../packages/web/application-host/lib/settings/settings-service.ts). Drafted sections use fixed `SettingsActionBar` with navigation/Host-switch guards; CAS conflicts fail explicitly.
- **Device preferences**: Each client installation owns its layout, fonts, keyboard mode, editor toolbar, diff presentation, auto-save and native notification delivery preferences. Local saved values take precedence on upgrade. The first successful Host settings load seeds missing browser preferences once. Electron persists notification delivery in its local profile for use while windows are closed. Agent settings actions for these fields go through the addressed client Surface. Directory panel history uses the selected Host identity and workspace path. Terminal shell choices load from the connected Host, and guarded switches drain queued settings writes before replacing the connection.
- **Mobile conversations**: The composer keeps its controls in one icon row. External Agent configuration lives under Session options. The right sidebar is a page on phones and can sit alongside the conversation on wide tablets. It uses the desktop surface registry and opens from the conversation header or the compact Work overview. Conversation metadata, native instance management and available app updates are in the right sidebar's menu.
- **Host settings**: Settings pages share the current Host session's read cache and ordered patch queue. Explicit save actions flush that queue and receive the matching Host's response. Git display layout stays with the device, and the editor and settings pages use the same device projection. Proxy credentials still use the egress credential endpoint and bind to the reference returned by the configuration save.
- **Extension catalog** — The Host session owns the catalog snapshot, observer, and mutation queue. A connection switch retires unsent operations and drops late results from the previous connection. Multi-step changes check their original connection before issuing the next request.
- **Repository view**: Git history and graph queries run when their dialog needs them. Each expanded commit shares one file-list request within the view. Desktop and mobile share remote discovery and the commit and sync workflow. Switching Host or leaving the repository view stops any follow-up pull or push while the owning Host settles a command it already accepted. Drafts in the desktop repository view use the authenticated Host and repository as their identity.
- **Repository actions**: Merge, rebase, conflict resolution and stash retry share one controller in the repository view. A retired session ends its UI sequence before any follow-up command. Conflict records are keyed by the original Host, account, conversation and repository. Workspace dialogs and their pending reads also retire with their Host session.
- **SSH connections**: An editor keeps its draft and baseline together for the selected connection. Concurrent status refreshes share one read. An event received during that read can advance the connection without a late snapshot restoring the older state.
- **PWA installation**: General and Appearance share the connected Host's settings read and save path for the install name and orientation. Both pages use the device's keyboard setting.
- **Projects & cross-device sources**: Stored in Host Settings; `ProjectEntry.source` binds remote resource Host + Documents workspace ID (offline remotes stay listed rather than vanishing). Local projects read trusted `.varin/settings.json`; remote project model defaults store on the coordinating Host keyed by stable `projectId`. Project files, Git worktrees, Native Workspace adoption, project actions, and remote external harnesses all route to the target resource Host without falling back to local paths.
- **Project registration and selection**: The current connection loads both from Host Settings. The device retains the manual-order preference. Icon responses, path resolution and pending navigation commands stay with their original connection, including reconnects to the same address.
- **Usage dashboard**: Reads `runtime.usage.summary` for the selected Agent Host using client local calendar/DST buckets, breaking down tokens, USD estimates, cache hits, and subscription/local channels, with CSV export on desktop/web.
- **Work Connections & Storage**: Work Connections composes client Host connections, resource Hosts (HTTP/SSH), and desktops without creating a second profile store. Storage settings preview deduplicated disk usage and reclaim candidates by opaque ID on the selected Host (never accepting raw delete paths from clients).
- **SSH diagnostics**: The open log dialog follows its connection owner. It fetches once on open and serializes refreshes. Changing the SSH connection or its Host closes the dialog and discards the previous owner's pending response.
