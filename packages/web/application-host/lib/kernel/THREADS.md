# Thread Application Host consumer

[thread-adapter.ts](thread-adapter.ts) and [thread-routes.ts](thread-routes.ts) connect native
conversations to the authenticated Application Host. Rust Catalog owns Threads, branches, history,
queues, Runs, Operations and durable events. The Host prepares model credentials and Sources;
[application-client](../../../../application-client/README.md) provides the client API.

The shared [event hub](event-hub.ts) and [client bus](../../../../application-client/src/thread-observation.ts)
provide live observations and resynchronize views after reconnects. Streamed text is transient until
history is committed. Closing a view leaves accepted work running.

## Research consumers

[research-runtime.ts](research-runtime.ts) connects conversation operations to research jobs. The
research service owns execution, logs and artifacts. The workbench displays job state and lets an
authorized user inspect or control it. Jobs can continue after their initiating Run finishes.

## Image input vertical

The composer accepts image attachments alongside text or on their own. The Host validates the input
and retains the image through the conversation's attachment owner. A model's configured image capability
determines whether the image can be submitted. Queue edits can retain or replace attachments.

## Retained PDF attachments

PDF uploads use the document material owner to capture the original bytes under the conversation's
scope. The reader and `document_read` use that retained snapshot. Submitted and queued inputs retain
access to their attached snapshots.

## Paged conversation projection

`runtime.thread.view` supplies a current history window, queues, Operations, context and an event
cursor. Older history is loaded in pages. Historical views keep their selected head, and the user can
return to the latest view. Active work remains visible even when its originating message is outside
the loaded page. Image previews use scoped readers; opening or downloading reads the original.

[Thread projection](../../../../ui/src/lib/agent-runtime/thread-projection.ts) and
[streaming state](../../../../ui/src/lib/agent-runtime/thread-streaming-store.ts) serve the shared
conversation UI. Switching Host, Thread or branch retires the old view's pending responses.

## Conversation branching

The user can create a conversation branch at a selected history point. Branches share their inherited
history and then continue independently. A conversation fork does not copy an active Run or workspace.
File isolation and code exchange are described in [collaboration](../../../../../docs/collaboration.md#file-sources-isolation--code-exchange).

## Explicit context summary jobs

The history UI can request a summary through a selected message, review the result and apply it to
later context. The source messages remain available. The user can cancel or resume preparation.
Automatic compaction is described in [runtime](../../../../../docs/runtime.md#context-preparation--compaction).

## Workspace source preparation

The composer can prepare a live directory, a fixed snapshot or an isolated editable copy on an
available Host. A local snapshot can include this window's unsaved editor buffers. The selected
Source belongs to the admitted Run. Isolated copies are working directories, and changes are brought
back through the existing integration workflow. [Sources](../../../../../docs/resources.md#source-selection--multi-location-execution)

## Initial trusted context

[thread-context.ts](thread-context.ts) prepares personalization and instructions for the admitted
Source. The runtime stores the effective context with the conversation. Later profile changes apply
at a subsequent request boundary. Project content and generated summaries keep their source identity.

## User clarification

`ask_user` lets a Run present a question with suggested or free-text answers. The conversation shows
the pending question and can answer or cancel it. The Run continues with the answer or explicit
no-answer result. Question answering does not grant file, process or other resource permissions.

## MCP action permissions

The shared [MCP permission owner](../mcp/DOCUMENTATION.md) presents approval requests in the
conversation. A decision applies to the indicated tool, arguments and scope. Run cancellation and
changes to the admitted owner or policy affect whether the pending call can proceed.

## Continuing Goals

[thread-goals.ts](thread-goals.ts) exposes Goals for a conversation. A Goal has an objective, an
optional token budget and controls to pause, resume, complete or cancel its work. The Goal panel keeps
local drafts while displaying accepted state, usage and conflicts. Completed Goals remain in history.

### Confirmed branch workspace

An idle branch can select a live workspace or chat-only mode. The selection applies to subsequent
inherited Runs; an individual send can choose another Source. The composer uses the selected Source
for file, directory and skill suggestions.

### Dormant launch work locations

An ordinary native launch can defer opening its saved default location until a file, process or
retrieval operation needs it. Location discovery can use saved information, while an explicit refresh
probes devices. If the location supplies new instructions, the operation returns them for the Agent
to apply before retrying. A native child without another selected Source can inherit the parent's
default for its admitted file tools. [Resource selection](../../../../../docs/resources.md#source-selection--multi-location-execution)
