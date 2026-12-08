# @varin/application-client

Framework-neutral APIs, DTOs and transport helpers for Web, Electron and mobile clients. The
Application Host owns durable state and privileged operations. [Architecture](../../docs/architecture.md)

## Package Boundary & Consumers

The package supplies `RuntimeAPIs`, HTTP clients, desktop bridge types and shared presentation data.
Web implements the runtime APIs, UI consumes them, and Electron supplies the desktop bridge. Relay
transport is injected by the client that owns it. API types live in [src](src).

## Transport, Host Switching & URL-Auth

`runtimeFetch` handles authenticated Host requests. Browser-owned downloads, assets, iframes and
WebSockets use the runtime URL resolver. Shared observation transport carries live updates; consumers
own their subscriptions and resynchronize after reconnect. Switching Hosts retires the old transport
and its pending views. [Transport](src/transport)

## Desktop IPC Contract (`src/desktop.ts`)

[desktop.ts](src/desktop.ts) defines desktop command, event, bridge and bootstrap types. Electron's
preload implements the bridge. The command catalog identifies which desktop calls are available to
remote clients.

## Native Threads API (`src/threads.ts`, `src/threads-http.ts`)

[threads.ts](src/threads.ts) defines conversation creation, history, submission, queues, navigation,
recovery, Run control, Goals, collaboration, materials, research and MCP interaction APIs. The HTTP
implementation is in [threads-http.ts](src/threads-http.ts). The Host authenticates each request;
Catalog owns the admitted conversation state. [Thread consumer](../web/application-host/lib/kernel/THREADS.md)

### Task-family messages, questions & follow-ups

`ThreadsAPI.messages` addresses accessible conversations and branches. Question and permission methods
respond to a displayed request. `ThreadsAPI.followups` manages scheduled or conditional continuations,
including time, process, file and research conditions. [Collaboration](../../docs/collaboration.md) ·
[Runtime follow-ups](../../docs/runtime.md#waits-follow-ups--long-lived-event-watches)

### Typed output media (`src/thread-media.ts`)

[thread-media.ts](src/thread-media.ts) reads retained text and media through their scoped owner.
`OutputBody.parts` retains presentation order. The conversation UI uses those parts for images and
attachments.

### Composer resources & frozen chat quotes

[source files](src/thread-source-files.ts) and skills describe the selected Source. Structured quotes
and their text ranges are defined in [content-reference.ts](src/content-reference.ts) and
[content-reference-input.ts](src/content-reference-input.ts). Draft selections become part of the
admitted input.

### Thread observation (`src/thread-observation.ts`)

[thread-observation.ts](src/thread-observation.ts) shares observation transport per Host and API.
Subscribers select conversation and event interests; reconnect and cursor gaps trigger resynchronization.

## Agent profile settings

[agent-profiles.ts](src/agent-profiles.ts) defines Agent profile and tool selections. Model connections,
MCP and user/project resources have their respective Host-owned APIs.

## Host Connections, Plugin Center & Standalone Clients

[host-connections.ts](src/host-connections.ts) manages saved Host connections.
[plugin-center.ts](src/plugin-center.ts) supports discovery, release preview and installation.
[external-agents.ts](src/external-agents.ts) and [usage.ts](src/usage.ts) expose standalone clients for
external conversations and usage summaries.

## Shared Conversation Organization & Project Bindings

[conversation-organization.ts](src/conversation-organization.ts) provides the principal's Catalog
navigation tree for groups, projects and native or external conversations. Project registrations and
Source selection belong to the Host. [Organization](../web/application-host/lib/conversation-organization/DOCUMENTATION.md)
