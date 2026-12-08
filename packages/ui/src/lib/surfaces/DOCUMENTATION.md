# Context Surfaces

The context-surface registry describes the workbench's resource panels, their icons, labels,
availability and initial width. The right rail opens a surface; users can reorder it and resize panels.
The UI retains active tabs and their view state in the current workspace.

The browser, files, terminal, chat and material readers use their existing resource owners. A material
view opens the selected conversation's retained document and can quote it back to that conversation.
Recovery displays the selected workspace and conversation's recovery history.

[ContextPanel.tsx](../../components/layout/ContextPanel.tsx) renders the registered surfaces;
[ContextPanelRail.tsx](../../components/layout/ContextPanelRail.tsx) renders their navigation.
The mobile shell presents its own layout.
