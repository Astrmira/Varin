# Language services

The Application Host supervises language-server configuration, protocol sessions and diagnostics.
Rust owns the actual process and pipe lifetime. Editors and explicit Host consumers use these services;
Agent code retrieval and structural reads use Tree-sitter.

## Entrypoints

| Responsibility | Entry |
| --- | --- |
| Sessions and provider selection | [supervisor.ts](supervisor.ts), [providers.ts](providers.ts) |
| Source and document views | [language-view.ts](language-view.ts) |
| LSP protocol | [wire.ts](wire.ts), [jsonrpc.ts](jsonrpc.ts) |
| API routes and extension capability | [routes.ts](routes.ts), [capability.ts](capability.ts) |
| Managed server preparation | [managed-servers.ts](managed-servers.ts) |

The distribution supplies TypeScript/JavaScript and several language providers as built-in extensions.
Go, Rust, C/C++ and Markdown servers can be prepared on demand by the Host running the service.

## Views

The editor's live buffers and a Host's saved or source-bound files have their own views. Each session
uses the selected workspace and provider. Source-bound requests retain the admitted Source, including
fixed or materialized workspaces. Server queries and diagnostics are associated with the document
version they describe.

## On-demand preparation

Language servers start for an editor or explicit language request. Settings can inspect available
programs, prepare a server, cancel preparation or retry failures. Supported packages can be downloaded
or imported on the executing Host. Installed programs and prepared packages can be used offline.
Project selection alone does not start a language server.

## Diagnostic results

Diagnostics use the caller's document view. Current, pending, stale and unavailable results are
reported separately; an editor can also display unversioned server publications. Server indexing can
leave semantic queries pending while syntax features remain available.

## Status

A session reports absent, starting, ready, degraded or failed. Provider disable or reload clears its
previous diagnostics. Project-provided commands require project trust and must be declared by the
server. Workspace source and process permissions follow the executing Host.

## Routes

Authenticated `/api/language/*` routes provide status, synchronization, feature requests, restart and
workspace disposal. The event stream carries status and diagnostic metadata. Electron uses the same
Application Host.

## Managed native servers

The executing Host owns its language-server inventory and installation directory. Go can use an
installed `gopls`; Rust Analyzer, clangd and Marksman have managed preparation. The settings page
shows package links and supports importing an official package for the executing Host. Downloads use
the Host's network configuration.

## Native owner lifetime

The kernel process owner starts and stops language-server processes. Shared sessions serve compatible
consumers; closing a view releases that view's interest.

## Private source-bound views

Explicit Host consumers can request language features against an admitted live, fixed or materialized
Source. Configuration follows the original project, and file access follows the selected Source.
