# Editor Workbench Kernel

The editor workbench owns workspace-scoped groups, tabs, resource-provider selection, commands and
panels. Shells compose these views; the [Document Registry](../../documents/DOCUMENTATION.md) owns
text buffers and revisions.

| Responsibility | Entry |
| --- | --- |
| Groups and tabs | [groups.ts](groups.ts) |
| Workspace layout and restore | [snapshot.ts](snapshot.ts), [persist.ts](persist.ts), [session.ts](session.ts) |
| Editor providers | [providers.ts](providers.ts) |
| Commands, context and menus | [commands.ts](commands.ts), [context-keys.ts](context-keys.ts), [menus.ts](menus.ts) |
| Terminal, problems and output panels | [panels.ts](panels.ts) |
| Editor view state | [view-state.ts](view-state.ts), [view-state-core.ts](view-state-core.ts) |

Users can split groups, move or pin tabs, and restore a workspace layout. A file can be opened in
multiple provider views, such as text and Git diff. Diff views distinguish staged and working changes
and coordinate with unsaved editor buffers. PDF, Markdown, browser and other material views retain
their own view state.

Desktop and Web use Monaco; mobile uses the document-bound CodeMirror editor. Profile changes alter
presentation defaults while preserving the underlying document. The IDE layout and user changes are
saved per workspace. Failed saves remain visible for retry or discard.

Language diagnostics appear in the Problems panel. The Host owns language servers, debug adapters,
tests and task processes. Agent/editor integration can attach selected context and apply reviewed
changes through the Document Registry. Remote editors retain the selected resource Host and workspace
identity across views and Host switches.
