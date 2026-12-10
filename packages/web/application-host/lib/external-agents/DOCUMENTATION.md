# External Agents module

This module connects external coding Agents, including Codex, Claude Code, Pi and ACP-compatible
programs, to Varin conversations. The Host owns adapters, process connections and source preparation.
The Rust Catalog stores harness bindings on Threads. Inputs, history, receipts, and resource retirement use the Thread lifecycle. [External Agents](../../../../../docs/external-agents.md)

## Key files

| Responsibility | Entry |
| --- | --- |
| Session lifecycle, observation and API routes | [service.ts](service.ts), [routes.ts](routes.ts) |
| Shared connection and transport contracts | [adapter.ts](adapter.ts), [transport.ts](transport.ts) |
| Codex and Claude adapters | [codex.ts](codex.ts), [claude.ts](claude.ts), [claude-bridge.ts](claude-bridge.ts), [claude-worker.ts](claude-worker.ts) |
| Pi and ACP adapters | [pi.ts](pi.ts), [acp.ts](acp.ts), [acp-files.ts](acp-files.ts), [acp-interactions.ts](acp-interactions.ts) |
| Session scanning and history | [native-sessions.ts](native-sessions.ts), [codex-history.ts](codex-history.ts), [claude-history.ts](claude-history.ts), [pi-history.ts](pi-history.ts), [acp-history.ts](acp-history.ts) |
| Profiles and executable discovery | [profiles.ts](profiles.ts), [installed-executable.ts](installed-executable.ts), [executor-discovery.ts](executor-discovery.ts) |
| Sources, attachments and code exchange | [thread-attachments.ts](../kernel/thread-attachments.ts), [attachments.ts](attachments.ts), [thread-code-exchange.ts](../kernel/thread-code-exchange.ts) |
| Managed Host transport | [managed-transport.ts](managed-transport.ts), [managed-capture.ts](managed-capture.ts), [managed-code-exchange.ts](managed-code-exchange.ts) |

## Ownership and invariants

Access to a conversation follows the authenticated principal. The execution Host owns its process,
source files and native Agent authentication. The coordinator keeps conversation state in Catalog.
Executable detection and launch use the same resolver on the execution Host.
[Installation](installations.ts) uses the program's owning installer. The execution device persists release checks, delays startup probing and refreshes stale results on settings open. Before an in-place update, resumable idle connections sleep and active sessions finish their work. Connection status identifies the operation holding the program and can cancel that operation with the execution device's management permission. Archive generations remain available while a tracked process is using them. The last successful capability catalogue remains available while a replacement connects.

Users can scan saved native sessions, join or copy them, and continue supported sessions in chat
or a terminal. Native session history and images are written into the Thread for the shared conversation UI.
Full scans use each Agent's directory reader once. A batch join keeps one reader per Agent on the execution
device, with a separate Catalog transaction and streamed stage updates and receipt for each session.
Codex history is read in pages on that connection. Joining and opening a Thread transfer turns to
the Catalog newest first, writing each turn's content objects as it arrives. The binding and history
are published together in chronological order once reading finishes. An interruption before commit leaves
the Thread unchanged and releases unpublished content for collection. A retry after commit finds the saved binding.
The coordinator settles each session before a managed execution device starts the next one.
Stopping a batch leaves its current session to finish. Import and open-time synchronization share the history writer.
The `external_sessions` tool lists and reads native history with a cursor.
The first synchronization of a migrated import restores available images in place using the original turn and message IDs.
Missing source images retain their placeholders. Attachment captures keep a fixed version for delivery.
The application-client derives tool presentation from the recorded protocol facts for display and export.

The shared composer supports recipient selection, handoff and Bot workflows. Thread notices use the conversation title. ACP file edits use the native file owner and participate in Recovery;
direct CLI or shell changes have the coverage described in [Recovery](../recovery/DOCUMENTATION.md).

Opened Threads read model and mode options from their bound session or the execution Host's configuration
cache. Without cached options, Codex reads its catalog directly from App Server. Connecting to the
original session fetches its current settings and is a separate action from browsing the catalog.
[Service](service.ts) owns idle reclamation and publishes connection changes to the authenticated Thread observer.
When an Agent rejects a recovery request, the connection details show its error message alongside Varin's explanation.
It checks the current idle policy of the execution device. Native work and option access refresh activity.
A process or device loss pauses a dispatched Run with the same reason shown by the connection status.
Message edits use the first user entry of a confirmed native turn. Codex in-place edits check the most recent turn before and after reverting. Native copies are checked against the retained turn count and the final retained turn before the Thread switches sessions.
[Next-step suggestions](../model-text/next-step.ts) share the Thread endpoint and settings. Codex and Claude Code keep their connection through prediction delivery or failure. Suggestions belong to the completed Run and its branch head.
