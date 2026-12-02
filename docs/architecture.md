# Varin Architecture

Varin consists of a shared workbench UI, a single trusted **Application Host**, and a private **Rust kernel**. Web, Electron, and mobile clients all talk to the same Application Host; there is no second backend or client-side conversation database.

- **Native conversations** execute in the Rust Agent runtime (`varin-runtime`), with Thread, HistoryBranch, Run, Request, and Operation persisted in its Catalog.
- **External harnesses** (Codex, Claude Code, Pi, ACP) keep their own execution loops; Varin persists bindings, deliveries, and observations in the same Catalog without inventing fake native Runs. See [external-agents.md](external-agents.md).
- **Workbench Profiles** (`varin.bot`, `default`, `varin.ide`) only change the UI shell, not execution identity, source, or permissions.

Related guides: [runtime.md](runtime.md) · [resources.md](resources.md) · [retrieval.md](retrieval.md) · [workbench.md](workbench.md) · [extensions.md](extensions.md) · [development.md](development.md)

## Process & Package Boundaries

```text
Web / Electron / Mobile renderer
  @varin/application-client (RuntimeAPIs, DTOs, HTTP + multiplexed observation WS)
    Application Host (packages/web/application-host)
      auth, model accounts, resources, MCP, Documents, research, ComputerService
      extension host & brokered extension children
      private Rust kernel (authenticated local socket / Windows named pipe)
        varin-runtime: Catalog, history, requests, execution engine, durable operations
        varin-kernel:  Storage, files, processes, compute, Host bridges
      private Knowledge owner + separate derived-semantic owner
```

- **`application-client`** defines framework-neutral APIs, DTOs, and typed failures. Its active connection owns in-flight reads, observations, and the identity reported by the authenticated Host. Explicit device-local calls keep their own transport and authentication. **`protocol`** holds shared domain and surface types. The private Rust wire is generated from [kernel/protocol/schema.json](../kernel/protocol/schema.json), with common TypeScript declarations imported from their runtime or SDK package.
- **`ui`** owns React presentation, Thread projections, the client Document Registry, and editor groups — never direct file writes, credentials, or durable execution.
- **`web`** is the Application Host. Electron embeds the same Host and adds native shell, preload, browser views (`WebContentsView`), notifications, and updates; mobile connects to a Host over HTTP/WS or relay.
- **Browser Use** is owned by Electron's trusted `BrowserOwner` and uses that Host's browser sessions.
- **Office documents** use the Host's format owner for package edits and managed engines for conversion and structural edits. The Source's file owner commits the resulting bytes through a native file transaction. See [Office documents](workbench.md#office-documents).
- **Assembly entrypoint**: [application-host/index.ts](../packages/web/application-host/index.ts). Trace owners from there; UI routes, path strings, and type tags never grant authority.

The protocol schema generates three surfaces: the private Host/kernel wire, public runtime types,
and the extension SDK. The Host and its bundled kernel ship as a matched build. Resource Nodes and
mobile clients can upgrade independently; use the capability advertised by the destination before
dispatching a new operation. Public SDK exports follow the package's compatibility contract. See
[Host services](../packages/web/application-host/lib/HOST-SERVICES.md) and [extensions](extensions.md).

The Application Host creates its calendar, paired-client authorization, legacy tunnel owner and notification channels for each start. Push registrations are persisted and client visibility belongs to the running Host. The tunnel owner retains its bootstrap sessions, live provider and pending transitions through shutdown. An embedded Host leaves process signals and uncaught exceptions to its parent. The standalone entry attaches those handlers for its own lifetime. Readiness starts after the listener and its producers are installed. A listener bind failure drains the owners created for that start.

Both Host roles stop admitting resource requests and close long-lived observers before draining
admitted resource requests. On the Application Host, Recovery drains before Documents, and external
Agents drain before their process and terminal owners. The original owner settles admitted work and
writes its receipts before storage closes. See the [shutdown order](../packages/web/application-host/lib/host-resources.ts).

## State Ownership

Each state domain has a single authoritative writer:

| State | Authoritative Owner |
| --- | --- |
| Thread, HistoryBranch, Run, Request, Operation, Wait, queues, usage | Rust `varin-runtime` Catalog & immutable ContentStore |
| External harness bindings, inputs, observations & delegation receipts | Rust Catalog / ContentStore (native session history stays in external harness) |
| WorkingState, blobs, file leases, process receipts, Recovery/Integration | Rust `varin-kernel` Storage |
| Active editor buffers & dirty revisions | Client Document Registry (physical I/O via Host Documents) |
| Directory registration, root admission, versioned doc coordination | Host Documents |
| Model channels, accounts, purpose settings, skills/instructions, MCP | Host domain services (frozen per Run at preparation) |
| Agent notes & standing instruction edits | Host personalization / Rust typed record |
| Environment captures, frozen model representations, input cursors | Rust Catalog / ContentStore |
| Plans, Bot knowledge, symbol graph | Private KnowledgeStore writer |
| Semantic vectors & indexes | Separate derived-semantic process |
| Semantic inference receipts | SQLite inference ledger in the semantic storage worker |
| Unsent conversation text | Client composer storage, scoped to the authenticated Host, principal, and conversation |
| Shell selection, layout & transient UI state | UI kernel & active shell extension |

Catalog and kernel Storage have independent schemas and format checks. Storage upgrades formats 22 through 24 to 25 in one SQLite transaction. Formats 22 and 23 convert the legacy metadata leaves of private filesystem trees and update branch heads, revisions, and retained pins, including pins whose source branch was deleted. Format 24 already owns those roots and only rebuilds the file receipt indexes and view. New file records persist versioned provenance separately from method arguments and results. Recovery, encoding, authorization and file inspection consume those typed facts for both current and historical records. Existing protocol responses and operation digests retain their original representation. A prepared publication resolves its private metadata roots through the migration mapping. Collection removes typed values and migration mappings when their target nodes are reclaimed. [Catalog](../kernel/crates/varin-runtime/src/catalog.rs) · [Storage](../kernel/crates/varin-kernel/src/storage/core.rs)

Project registrations live in Application Host Settings (shared across clients of that Host); Catalog conversation organization references only `projectId` per authenticated principal. `ProjectEntry.source` binds a `SourceResourceOwner` + target workspace ID (defaulting to local); identical names or paths on different Hosts are never merged.

The authenticated Thread identity endpoint lets the client recognize the same Host through a
different address or relay. A [Host session](../packages/application-client/src/transport/runtime-switch.ts)
owns the authenticated transport, in-flight reads, caches, and subscriptions for that connection.
A switch runs the current editor's save barrier and flushes unsent composer text before retiring
the old connection. The previous view remains available if the barrier fails. Retired responses
stay with their origin. Dispatched work continues on its original Host. Older Hosts use their
connection scope. Device-local actions keep their own transport during a switch.

Host HTTP calls use [explicit transport](../packages/application-client/src/transport/runtime-fetch.ts)
for destination, authentication and relay routing. The [shared SSE parser](../packages/application-client/src/transport/sse-stream.ts)
decodes frames; each subscriber owns its cursor and retry rules. Browser-loaded images, previews,
and worker scripts use URLs resolved for their resource or application owner.

## Admission, Execution & Observation

1. **Admission**: Host validates real Thread/branch and inputs, prepares models, credentials, Source, policy, and extension candidates. Rust Catalog durably admits and freezes the Run/request config and body; `RunSupervisor` drives the frozen `RunDriver` (built-in Rust loop by default, or trusted `varin.agent.driver@1`). Settings edits never rewrite already-admitted work.
2. **Reads & Projections**: UI queries `ThreadsAPI` for composite snapshots and paged history. Catalog serves metadata on a dedicated read-only connection and reads bodies outside the writer lock.
3. **Observation Bus**: Host reads durable events via a shared reader while enforcing per-observer principal/cursor/interest. Direct browser clients multiplex whitelisted long-lived observations over `/api/varin/observations/ws` (relays reuse the same channel) to avoid HTTP/1.1 connection exhaustion without accepting arbitrary writes. Terminal and voice WebSockets stay separate.
4. **Streaming vs Durable**: Transient tokens, public thinking, and tool args live per-request in streaming state and are replaced when durable history commits. Slow/closed views or disconnects never block or cancel execution. See [runtime.md](runtime.md#reads-and-observation) and [kernel adapters](../packages/web/application-host/lib/kernel/DOCUMENTATION.md).

## Trust, Completion & Storage Upgrades

- **Auth & Ownership**: HTTP auth resolves once per request; routes verify immutable Thread/Run/Operation/Input ownership by declared fields (never by scanning opaque bodies). Private work is isolated per principal; non-owner authenticated users have read-only access to public work. See [ui-auth](../packages/web/application-host/lib/ui-auth/DOCUMENTATION.md) and [ownership-resolver.ts](../packages/web/application-host/lib/kernel/ownership-resolver.ts).
- **Least Authority**: Tool visibility is not permission. Project trust, client identity, tool policy, invocation, and resource owner each enforce their boundary. Capability tags and logical scheduling are not an OS sandbox.
- **Stop vs Cancel**: HTTP abort, cancel intent, and actual executor stop are distinct facts. Original owners retain leases and cleanup until confirmed exit; unknown side effects are never auto-replayed.
- **Upgrades**: Catalog format upgrades run transactionally in [catalog_upgrade.rs](../kernel/crates/varin-runtime/src/catalog_upgrade.rs) before advancing epoch or resuming work. Unknown, newer, or corrupt stores fail closed read-only without mutating user assets.
- **Binary Integrity**: Installed Hosts verify the adjacent Rust executable's build, wire protocol, and architecture manifest.
