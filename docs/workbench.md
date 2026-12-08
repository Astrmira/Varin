# Workbench, Documents & Presentation

The workbench provides shared conversation, document and resource views for Varin, Workbench and IDE
profiles. The Application Host owns privileged services and persistent work; the shared UI owns
presentation and client-side editor state. [UI modules](../packages/ui/DOCUMENTATION.md)

## Responsibility Map

| Owner | Responsibility |
| --- | --- |
| Application Host | Documents, files, projects, models, resources and extension services |
| Application client | Framework-neutral API and transport |
| Document Registry | Open text buffers, revisions, saves and conflicts |
| Editor Workbench Kernel | Groups, tabs, providers and layout |
| Runtime and domain owners | Conversations, execution, terminals, Git and language services |

## Profiles, Shells & Visual Transitions

The built-in profiles are Varin, Workbench and IDE. A profile selects the shell and its presentation;
conversations and open editors retain their owners across changes. Desktop, Web and mobile use the
selected Host for its available services. The desktop companion has its own settings and sleep control.
[Extensions](extensions.md)

## Chat Reading, Composer & User Intervention

Chat offers chronological, conversation-first and answer-focused reading modes. Work steps can fold;
delegations, questions and interactive cards remain visible. The composer supports commands, skills,
files, images, references and model/thinking selection. Users can answer questions, approve or deny
requests, and inspect context usage. [Conversation UI](../packages/ui/src/components/conversation/DOCUMENTATION.md) ·
[Interactive content](interactive-content.md)

## Text Documents, Buffers & Editors

Documents provides revisioned text reads and writes; Files provides browsing and binary operations;
Workspace provides projects, trees, Git and uploads. Desktop/Web use Monaco, and mobile uses
CodeMirror. Open buffers, conflicts and unsaved edits belong to the Document Registry. Editor groups,
tabs and layout belong to the Workbench Kernel. [Documents](../packages/ui/src/lib/documents/DOCUMENTATION.md) ·
[Editor workbench](../packages/ui/src/lib/workbench/editors/DOCUMENTATION.md)

## Office Documents

The workbench opens Office files in a structured reader with optional rendered preview. Users can
quote document selections or open the original in an external Office application. Agents use
`document_read`, `office_write`, `office_export` and `office_environment` for document work.
Supported desktop bridges can interact with an open Office application. Changed Office files use the
same recovery workflow as other files. [Office formats](../packages/web/application-host/lib/office/DOCUMENTATION.md)

## Conversation Continuity & Shared Navigation

Native and external conversations share attachment, quote and image presentation. The session tree
can create a branch or restore the selected branch to an earlier point. The composer displays a sent
message immediately and keeps the user's reading position when they are viewing older history.

Conversation organization provides shared project and folder navigation across shells. Bot groups
are separately owned by the Bot sidebar. Moving a navigation item does not move its files or change
its execution Source. [Organization](../packages/web/application-host/lib/conversation-organization/DOCUMENTATION.md)

## Settings, Projects, Usage & Storage

Settings presents device preferences and the selected Host's models, Agents, capabilities, projects,
connections and data. Device layout and display preferences stay with the client; Host configuration
and project registrations stay with the Host. Remote project files and tools use the selected resource
Host. The usage dashboard shows model usage and estimates; Storage offers usage and cleanup previews.
[Settings](../packages/ui/src/components/sections/shared/DOCUMENTATION.md) · [Resources](resources.md)
