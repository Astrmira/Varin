# Shared UI

`@varin/ui` is the React presentation shared by Web, Electron, and mobile. It owns client-side projections and workbench kernels, not privileged filesystem, credential, shell, or process work. Surface packages supply `RuntimeAPIs`; shared code imports contracts and transport primitives from `@varin/application-client` without hardcoding origins, IPC channels, credentials, or local paths.

Cross-cutting architecture docs:
- [Workbench and presentation](../../docs/workbench.md) — cross-feature invariants
- [Extensions](../../docs/extensions.md) — contribution and service ownership
- [Runtime](../../docs/runtime.md) — native Thread/branch, Catalog, and Application Host boundary

**Layer boundary**: framework-neutral `src/lib` kernels never import official `src/workbenches`. Narrow `features` adapters connect React/stores to those kernels. Extensions must use the SDK mount/controller seams rather than importing product UI internals.

## Module navigation

| Area | Owner and local reference |
| --- | --- |
| Official shells | `src/workbenches` — Varin, Agent workbench, IDE, Bot, and Settings composition |
| Extension integration | `src/lib/extensions` — catalog, loader, mounts, slot consumers, owner-bound services |
| Profile handoff | `src/lib/workbench/profile-transition.ts`, `src/lib/extensions/workbench-shell-transition.ts` |
| Text state | [Document Registry](src/lib/documents/DOCUMENTATION.md) |
| Groups, tabs, providers, restore | [Editor Workbench Kernel](src/lib/workbench/editors/DOCUMENTATION.md) |
| Desktop/Web file editor | [Monaco](src/lib/monaco/DOCUMENTATION.md) |
| Mobile and embedded editors | [CodeMirror](src/lib/codemirror/DOCUMENTATION.md) |
| Agent/editor attachments & patches | [Agent/editor bridge](src/lib/agent-editor/DOCUMENTATION.md) |
| HTTP, browser URLs, switching | [Application client](../application-client/README.md) |
| Shared projections & preferences | [Store ownership](src/stores/DOCUMENTATION.md) |
| Agent resource-panel navigation | [Context surfaces](src/lib/surfaces/DOCUMENTATION.md) |
| Settings primitives & save feedback | [Settings components](src/components/sections/shared/DOCUMENTATION.md) |
| Conversation controls & runtime | `src/components/thread`, `src/lib/agent-runtime`, `ThreadsAPI` |
| Conversation presentation | `src/components/conversation` — virtual timeline, message/tool cards, menus, sidebar |
| Purpose-specific tools | `ChatDelegation`, `ChatResourceTools`, `ChatSourceTools`, `ChatProcessTool`, `ChatWorkTools`, `ChatMaterialsTool`, `ChatEnvironmentTools`, `ChatComputerTools`, `ChatFollowupTool`, `ChatMcpTool` (`toolInvocation` preserves gateway/native ownership) |
| Interactive content | `src/lib/interactive-ui`, `src/components/interactive-ui` ([contract](../../docs/interactive-content.md)) |
| Connected browser resources | `src/components/workbench/BrowserResourceView.tsx`, `src/components/workbench/ConnectedBrowserPane.tsx` |
| Theme and shared chrome | `src/lib/theme`, `src/styles`, `src/components/ui` |
| Motion tokens & preference | `src/lib/motion`, `src/styles/motion.css`, `src/components/providers/MotionProvider.tsx` ([Motion](#motion)) |
| Icons | [Sprite-backed Icon contract](src/components/icon/README.md) |

## State, fencing, and lifecycle invariants

### Ownership & fencing

Shells own presentation. Documents, editors, terminals and execution retain their shared or Host
owners across shell changes. Switching Host or conversation invalidates responses for the previous view.
The [Document Registry](src/lib/documents/DOCUMENTATION.md) owns unsaved text and editor revisions.

### Cache, failure, and storage semantics

Cached views preserve the last known data while loading or showing a failure. Conversation load errors
provide retry while retaining drafts. Navigation and preferences use the UI stores; streaming output
and editor text stay with their respective owners.

### Connected browser resources

The browser resource panel shows the selected browser's live observation. It retains the resource and
page identity when moving between workbench views. The user can take over or return control through the
resource owner.

## Streaming, timeline, and conversation projection

### Host observation & streaming

[Thread projection](src/lib/agent-runtime/thread-projection.ts) reads durable history and activity;
[streaming state](src/lib/agent-runtime/thread-streaming-store.ts) provides the live response. The
shared timeline renders those states without treating a viewport as the end of history.

### History, virtual timeline, and context

The timeline loads history in pages, supports historical navigation and keeps scroll position per view.
Usage and context information can load independently of message bodies. [Conversation presentation](src/components/conversation/DOCUMENTATION.md)

### Chat modes, tools, and composer

Chat supports chronological, grouped-answer and conversation-first layouts. Completed work can fold
while replies and interaction cards remain visible. Files and images open through the original Source
or retained attachment owner. New conversation drafts remain local until the first send. Model and
thinking controls affect the appropriate next input; the thinking slider previews a drag before commit.

### Work overview, collaboration, interactions, and processes

The work overview and collaboration feed show delegated tasks, messages, reports and file changes.
Questions and permissions retain their own user actions. Closing an attached terminal detaches the
view; process control remains with its owner.

## Shared conversation organization

Catalog owns conversation containers, order and placement. The workbench, IDE and Bot navigation use
shared organization projections. Bot grouping is owned separately by the Bot sidebar organization.
See [workbench](../../docs/workbench.md) and [Bot](../../docs/bot.md).

## Motion

### Tokens, layers, and preference

[Motion tokens](src/lib/motion/tokens.ts) and [motion styles](src/styles/motion.css) are shared across
transitions. The user can choose full, reduced or disabled motion; reduced motion follows the system
preference when applicable. Hidden or offscreen content pauses repeating effects.

### Frame drivers, streaming pace, and UI choreography

Shared motion utilities drive scrolling, transitions and streamed text. Timeline follow yields to
user scrolling and selection. [Conversation presentation](src/components/conversation/DOCUMENTATION.md)
describes message and work-process behavior.

### Motion Lab

`packages/web/motion-lab` displays conversation and layout components with simulated streams. Run its
Vite configuration from `packages/web` to inspect motion and interactions.

## Theme, authoring, settings, and plugin center

Themes use shared semantic CSS tokens. [Theme authoring](../../docs/ops/CUSTOM_THEMES.md) covers custom
themes. The i18n owner provides localized interface and accessibility text. Settings retain unsaved
form drafts while the Host owns saved configuration and credentials. The extension center uses the
Host's catalog, review and installation owners.
