# Interactive Chat Content & User Quoting

Assistant replies can contain declarative `varin-ui` blocks and sandboxed HTML works created by
`render_ui`, alongside Markdown, tables and Mermaid. [Interactive UI tools](../packages/extension-builtins/src/interactive-ui-tools.ts)

## Inline Declarative Blocks (`varin-ui`)

Top-level assistant blocks can present choices, inputs, forms, disclosures, tabs, embeds, object links
and card grids. Actions can fill an editable draft, copy, open a reference or offer an explicit Send
button. Long choice lists support search. Group chats show readable versions of interactive elements.
Copy and export render readable text; JSON export preserves the definitions.

## Native Object References (`type: "object"`)

Object cards can reference conversations, plans, files, retained materials, recovery operations and
usage. The relevant owner checks access when a user opens or reads a reference. Material cards can
show a saved title, domain and citation range.

## HTML Artifact Creation & Revision (`render_ui`)

`render_ui` creates or revises an artifact using declarative content or file changes. A revision uses
its existing `ref`; file paths are relative to the artifact. Works can appear inline or expanded, and a
Bot can embed a child's work. The work menu offers source, quoting and image export. Desktop captures
the visible frame; Web uses a DOM redraw that may omit externally loaded assets.

### Sandbox & `window.varinUI` Bridge

HTML executes in an isolated `allow-scripts` frame with theme variables and reduced-motion preference.
Local imports resolve within the artifact. The page API exposes:

- `state` and `saveState(json)` for saved view state.
- `setContext(json)` for content supplied when a user references the work.
- `compose({ text, includeContext? })` to fill an editable draft.
- `requestActions([{ key, type, label, text?, ref?, includeContext? }])` to request platform actions.

[Runtime and store](../packages/web/application-host/lib/interactive-ui/runtime.ts) · [Authoring examples](../packages/extension-builtins/src/interactive-ui-tools.ts)

## Reading Artifacts & Live Screens (`resource_read`)

`resource_read` can inspect an artifact or live view's summary, source, saved state, screen or
structure. A screen or live state requires a connected view. Desktop captures the visible frame;
other clients use a viewport-clipped DOM redraw.

## User Quoting & Draggable Composer Markers

Users can quote selected prose, tool results, files, images and interactive content. The composer
holds structured references and movable markers; history shows their saved previews and source links.
Removing a marker and removing an attached object are separate actions. [Content references](../packages/ui/src/lib/agent-editor/contentReferences.ts)

## Charts, Tables & Media

Mermaid supports static charts. HTML works can provide interactive charts. Tables offer an expanded,
sortable view, and audio/video use the browser's native controls.

## Ownership, Branching & GC

The Host interactive UI owner stores work revisions and view state. A branch can inherit a work and
then edit its own copy. The conversation and resource owners retain referenced content while needed.
[Store](../packages/web/application-host/lib/interactive-ui/store.ts) · [Client API](../packages/application-client/src/interactive-ui.ts)
