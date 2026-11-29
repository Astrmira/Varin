# Interactive Chat Content & User Quoting

Assistant responses support two interactive tiers alongside normal Markdown/math/tables/Mermaid:

1. **Inline declarative blocks (`varin-ui` fenced JSON)** display choices, inputs, forms, disclosures, tabs, embeds, native object links and read-only card grids between prose paragraphs.
2. **Custom HTML/JS artifacts (`render_ui`)**: Full sandboxed interactive charts, calculators, and custom tools rendered inline at natural content height (or expanded to sidebar/fullscreen).

## Inline Declarative Blocks (`varin-ui`)

- Only top-level `varin-ui` fences in assistant messages execute (user messages, tool raw outputs, quotes, and nested code examples stay plain text). Incomplete streaming blocks show placeholders; invalid JSON shows readable errors + raw text without auto-calling the model.
- Supported `type`s include `choice` (`multiple`, `allowOther`), `input` (`text` | `textarea` | `number` | `range` | `date`), `form` (`fields`), `disclosure`, `tabs`, `embed` (`ref: "ui:<id>@<rev>"`), `object` (`ref: "<nativeRef>"`) and `cards`.
- **Actions**: String `action` fills an editable draft in the composer; object `action` supports `compose | reference | copy | open | send`. Selections never auto-send — explicit `send` runs through a platform-owned button outside the widget using the normal thread input/queue owner.
- Long option lists in `choice` and `ask_user` open a searchable menu. Filtering preserves the selected answers and their preview. Multi-select shows the selected count. A selectable draft stores each option's full Markdown body in `{key, label, content}`. The selected body stays visible and the compose action includes it in the draft. Range inputs accept both slider movement and typed numbers, aligned to the slider bounds and step.
- A `cards` block has optional `label` and `note` and an `items` array. Each item has a `title` and can include a prominent `value`, Markdown `detail`, labelled `fields`, and a native object `ref`. Cards mount without registering a UI view. Inline cards render directly from the message, and cards created through `render_ui` retain their work revision. Copy and export include the card details, fields, references and note.
- Detailed model examples live in `render_ui`'s on-demand metadata (`tool_describe({ name: "render_ui", detail: "full", path: "/examples" })`), not permanently stuffed into system prompts.
- Group timelines render Bot-authored cards, disclosures, tabs and native object links from the publishing execution. Choices, inputs, forms and embeds use the same readable text as an export. User messages remain plain text.
- **Copy & Export**: Turn copy and Markdown export convert valid declarative blocks to readable text from the original assistant message; JSON export preserves raw definitions; HTML download produces a standalone snapshot with embedded media/state (no host save/send channel).

## Native Object References (`type: "object"`)

References never grant new access; opening/reading goes through the owning service:

- **Task / Agent.** A Thread ID or dispatch operation ID opens the original conversation. Calls to `dispatch` and `send` already render their own cards. An object link lets the assistant refer back to that work in another reply.
- **Plan**: `plan:...` → scoped to `(Host, Thread, branch)`; mismatched older refs stay explicit instead of substituting latest plan.
- **File** cards show the file type, name and containing directory. `file:<encodeURIComponent(callId)>/<encodeURIComponent(path)>` resolves via the original file tool call's owner.
- **Material** cards use the retained tool result's title and final URL to show the title and domain where available, along with the cited line range. Opening a `varin-material://` citation checks the Thread material scope. Rendering the card requires no request to the original site.
- **Recovery / Usage**: `recovery:<opId>` opens the recovery panel. In a group, it opens the publishing branch’s read-only recovery history at that operation. `usage:<threadId>/<branchId>` shows context usage.

## HTML Artifact Creation & Revision (`render_ui`)

```ts
type RenderUiInput = {
  ref?: string;
  title?: string;
  entry?: string; // default: "index.html"
  content?: unknown; // declarative varin-ui JSON (mutually exclusive with changes)
  changes?: (
    | { file: string; op: "write" | "append"; text: string }
    | { file: string; op: "edit"; edits: { oldText: string; newText: string }[] }
    | { file: string; op: "delete" }
  )[];
};
```

- Omit `ref` to create; pass `ref` to create a new immutable revision (CAS-checked against the admitted base revision). Paths are artifact-relative only (no `..`, absolute paths, or project file writes).
- Streaming deltas update iframe DOM per paint frame with scripts disabled until the saved revision commits. Each revision executes scripts once per iframe (reconnects do not re-run scripts).
- A Bot can embed a work created by a child Agent by placing the fixed revision returned by `render_ui` in an inline `embed`. The work is scoped to the task family’s root Thread. When a tool result and an embed refer to the same work in one turn, they share one full inline view. View sessions preserve state and scroll position across virtual list unmount and sidebar expansion.
- The inline work menu is available on hover and focus on desktop and stays visible on touch. Right-clicking a canvas or SVG opens the work menu when the page leaves the event unhandled. Editing controls, links and application widgets still receive their own menu events. Source view highlights supported source files with the active theme.
- **Save visible area as image** exports a PNG of the work inside the current viewport, including canvas pixels and current form values. The desktop client captures the visible frame. Web uses a DOM redraw, whose image can omit externally loaded images and fonts.

### Sandbox & `window.varinUI` Bridge

HTML runs in an `allow-scripts` sandbox with an isolated origin, inheriting Varin theme CSS variables (`--background`, `--foreground`, `--muted`, `--primary`, `--border`, `--card`, etc.) and reduced-motion preference.

- Local module imports resolve against artifact files; `@varin/ui` provides built-in `controls` (`install`, `button`, `field`, `status`); `media:<resourceId>` pins session image bytes; `d3` and `chart.js/auto` map to pinned CDN versions.
- The frame styles `varin-card`, `varin-grid`, `varin-row`, `varin-stack`, `varin-metric`, `varin-badge`, `varin-progress`, `varin-segments`, `varin-range` and `varin-controls` during preview, execution and standalone HTML export. Authors can use the classes in plain HTML.
- A failed network module can surface the possible import-map dependencies. Map tiles reveal the visible map area to the provider. Use a provider compatible with the frame’s no-referrer policy. Public OpenStreetMap raster tiles require attribution and a valid web Referer. [OpenStreetMap tile policy](https://operations.osmfoundation.org/policies/tiles/)
- Fixed page API (no `send`, no model/FS/credential access):
  - `window.varinUI.state`: initial saved JSON state (`null` if unsaved)
  - `await window.varinUI.saveState(json)`: persists sequentially via Host `ui.view`
  - `window.varinUI.setContext(json)`: supplies discussion context when referenced
  - `await window.varinUI.compose({ text, includeContext? })`: fills editable composer draft
  - `await window.varinUI.requestActions([{ key, type, label, text?, ref?, includeContext? }])`: asks the platform chrome outside the iframe to render action/send buttons

## Reading Artifacts & Live Screens (`resource_read`)

`resource_read({ kind: "ui", ref, view })` reads artifacts (`ui:...`, `ui:...@N`), live instances (`ui-view:...`), snapshots (`ui-snapshot:...`), and user selections (`ui-selection:...`).

- Views: `summary`, `source` (directory or file range), `state`, `screen`, `structure`.
- Requesting `screen`/`state`/`structure` on a bare `ui:` ref returns `ui_view_required`; disconnected views return `ui_view_disconnected`; unsupported screenshot platforms return `ui_screen_capture_unsupported`.
- Desktop captures the visible iframe region (`screen`); other platforms fall back to DOM redraw (`dom`, clipped to visible viewport). Read-only observation never clicks, scrolls, or mutates the page.

## User Quoting & Draggable Composer Markers

- **Capture** supports text selections, block context menus, whole-turn assistant prose and cards, individual tool results, file and image owners, declarative state, and HTML context or selected regions. Selecting text inside a presentation card keeps the selected text and the original message and card position.
- **Draft model**: Quotes enter `ThreadDraft` as structured objects with atomic CodeMirror markers (`[Quote N]` / `[Image N]`) movable/deletable/undoable as one transaction. Deleting a marker keeps the attached object; removing the attachment deletes all its markers and renumbers. Typed plain text `[Quote N]` never fabricates references.
- **Contract**: `ContentReference` separates human text + real media/attachments from `source` metadata (internal IDs/URLs are never appended to user prose). History messages render clickable markers opening frozen previews; "Locate source" is separate and fails gracefully when moved/deleted.

## Charts, Tables & Media

- Mermaid `mermaid` fences with `xychart-beta` support static bar and line charts in single conversations and group messages. HTML works can add input, filtering and hover interactions.
- **Expand table** opens a detached table preview with sortable columns. The in-chat table retains its original row order and message offsets.
- The browser plays typed audio and video output with its native controls. Selecting play fetches the original bytes from the media owner. The preview releases its local URL when closed or unmounted.

## Ownership, Branching & GC

| Entrypoint | Responsibility |
| --- | --- |
| [interactive-ui-tools.ts](../packages/extension-builtins/src/interactive-ui-tools.ts) | `render_ui` tool schema & builtin binding |
| [interactive-ui/runtime.ts](../packages/web/application-host/lib/interactive-ui/runtime.ts) & [store.ts](../packages/web/application-host/lib/interactive-ui/store.ts) | Revision semantics, view observation, Rust Storage (`ui.work`, `ui.view`, `ui.snapshot`, `ui.selection`) |
| [application-client/src/interactive-ui.ts](../packages/application-client/src/interactive-ui.ts) | Client DTOs & observation transport |
| [work-projection.ts](../packages/ui/src/lib/interactive-ui/work-projection.ts) & [InteractiveUiCard.tsx](../packages/ui/src/components/interactive-ui/InteractiveUiCard.tsx) | Streaming projection, iframe sandbox, capture & export |
| [ChatContextMenu.tsx](../packages/ui/src/components/conversation/ChatContextMenu.tsx), [sourceBlocks.ts](../packages/ui/src/components/chat/markdown/sourceBlocks.ts), [chatQuoteObjects.ts](../packages/ui/src/components/conversation/chatQuoteObjects.ts) | Quote capture for prose, tools & media |
| [contentReferences.ts](../packages/ui/src/lib/agent-editor/contentReferences.ts), [markers.ts](../packages/ui/src/components/chat/composer/editor/markers.ts), [ContentReferencePreview.tsx](../packages/ui/src/components/conversation/ContentReferencePreview.tsx) | Draft objects, atomic markers & frozen history previews |

- **Scope & Leases**: Scoped to the Thread's task family; view connections hold replaceable client leases (reconnect invalidates stale leases).
- **Branch isolation**: Forking flushes mounted declarative/HTML views first, freezes state at the fork cutpoint, and restores unambiguously matched views into an independent child-branch lease. Editing a declarative/HTML work on another branch clones an independent copy.
- **GC**: Draft removals release unused selections/snapshots after checking live Catalog retention roots. Full family deletion waits for executors and active UI reads/writes to settle, then atomically releases unreferenced UI records and queues physical blob cleanup (preserving shared blobs).
- **Real-browser acceptance**: See [runtime-acceptance.md](runtime-acceptance.md).
