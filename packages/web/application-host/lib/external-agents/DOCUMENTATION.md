# External Agents module

Bridges external coding-agent CLIs and harnesses (Codex, Claude Code, Pi RPC, and ACP-compatible programs such as OpenCode, Gemini CLI, Hermes, etc.) into Varin's Catalog, observation stream, attachment capture, and managed remote-Host execution. See [docs/external-agents.md](../../../../../docs/external-agents.md).

## Key files

| File(s) | Responsibility |
| --- | --- |
| [`service.ts`](service.ts), [`routes.ts`](routes.ts) | `ExternalAgentsService` lifecycle/connection pool, SSE observation (`/api/external-agents/observe`), and `/api/external-agents/*` action & attachment routes |
| [`adapter.ts`](adapter.ts), [`transport.ts`](transport.ts), [`context-usage.ts`](context-usage.ts), [`interaction-form.ts`](interaction-form.ts) | Common `HarnessConnection` contract, JSON-RPC/process transport, protocol context-usage tracking, and structured interaction forms |
| [`codex.ts`](codex.ts), [`claude.ts`](claude.ts), [`claude-bridge.ts`](claude-bridge.ts), [`claude-worker.ts`](claude-worker.ts), [`claude-content.ts`](claude-content.ts) | Dedicated Codex and Claude Code SDK/worker adapters |
| [`native-sessions.ts`](native-sessions.ts), [`codex-history.ts`](codex-history.ts), [`claude-history.ts`](claude-history.ts), [`pi-history.ts`](pi-history.ts), [`acp-history.ts`](acp-history.ts) | Original session identity, directory and transcript reads, native checkpoints, and history item projection |
| [`native-session-projects.ts`](native-session-projects.ts) | Device-scoped project placement for adopted conversations |
| [`conversation-export.ts`](conversation-export.ts) | Original conversation export with explicit history boundaries and optional attachment bytes |
| [`pi.ts`](pi.ts), [`pi-content.ts`](pi-content.ts), [`pi-version.ts`](pi-version.ts) | Pi >=1.5 delta-only RPC adapter and version gate |
| [`acp.ts`](acp.ts), [`acp-content.ts`](acp-content.ts), [`acp-files.ts`](acp-files.ts), [`acp-interactions.ts`](acp-interactions.ts), [`acp-options.ts`](acp-options.ts), [`hermes-gateway.ts`](hermes-gateway.ts) | Generic ACP protocol adapter, native-owner file bridge, permission/form interactions, and Hermes gateway bridge |
| [`profiles.ts`](profiles.ts), [`profile-launch.ts`](profile-launch.ts), [`dedicated-options.ts`](dedicated-options.ts), [`installations.ts`](installations.ts), [`installed-executable.ts`](installed-executable.ts), [`executor-discovery.ts`](executor-discovery.ts), [`capability-cache.ts`](capability-cache.ts) | Built-in CLI profiles, executable discovery/installation, delegation executor choices, and launch-keyed capability cache |
| [`source.ts`](source.ts), [`attachments.ts`](attachments.ts), [`attachment-capture.ts`](attachment-capture.ts), [`code-exchange.ts`](code-exchange.ts) | Prepared workspace/child sources, immutable file attachment capture, and three-way code exchange |
| [`managed-transport.ts`](managed-transport.ts), [`managed-capture.ts`](managed-capture.ts), [`managed-child-source.ts`](managed-child-source.ts), [`managed-project-source.ts`](managed-project-source.ts), [`managed-code-exchange.ts`](managed-code-exchange.ts) | Coordinator-to-target managed remote Host transport, capture, source preparation, and remote code exchange |

## Ownership and invariants

- **Catalog & principal isolation**: Product conversation records, revisions, and child-operation bindings live in the coordinator's Rust Catalog. `/api/external-agents/*` authorizes every conversation/child against the authenticated principal; `configure`, `installations`, and `installation-log` require Host configuration/execution access.
- **Process & file boundaries**: External adapters run inside Rust-owned process trees (`createKernelProcessService`). ACP file edits route through [`acp-files.ts`](acp-files.ts) into the native file owner with version conflicts rather than bypassing Documents/Storage.
- **Executable discovery**. Detection, version probes, and launch share the program resolver on the execution Host. Configured paths and `PATH` take precedence. Fallbacks cover user bin directories, known npm package entries, and verified product-specific installations such as the CLI shipped with `claude-agent-acp`.
- **Immutable inputs & receipts**: Attachments are captured into immutable storage (`attachment-capture.ts`) before reaching an adapter—never forwarded as raw untrusted paths. Steering acknowledgements (`HarnessSteeringReceipt`) are native transport ACKs, never proof the model read the input.
- **Capability cache & usage**: `capability-cache.ts` keys only on launch identity (`command`/`args`), caching protocol metadata only (never auth methods, credentials, or transient errors). `context-usage.ts` reports self-reported protocol values separately from Varin's native usage ledger.
- **Managed remote execution**: Target Hosts retain source bytes, capture, and code-exchange mutations locally without creating a target product Thread; the coordinator holds only Catalog records and receipts.
- **Native session history**: Short-lived readers work independently of the
  live prompt connection. Paired target Hosts verify
  the session directory before returning history. The coordinator issues
  references scoped to the principal, configuration and native store. Catalog
  inserts the binding and first page together. Older pages commit both content
  and cursor, and a recovered native turn keeps its original product identity.
  History projects image content into the same media field used by live
  observations. Codex data images and readable local image files become
  snapshots on the original execution device. Desktop attachment instructions
  for those images are removed from the displayed request. Missing images keep
  their placeholder; re-reading can fill missing media on existing imported
  items by their original identity, without adding turns or replacing saved images.
  Claude Code, Pi and ACP use the same presentation for the media they record,
  including structured tool results. Scan previews and conversations share the
  image viewer.
- **Native session scanning**. The user selects a device and scans one Agent at
  a time. A scan drains the original directory cursor within a single reader
  lifetime. Managed reads keep the target Host's directory checks. OpenCode uses
  the same ACP session directory as other ACP Agents. Pi scan results use the
  same installed RPC version requirement as continuation.
- **Adoption and deletion**. The coordinator uses the most specific registered
  project folder on the original execution device for new entries. Each item
  commits its first history page and placement with its own request key.
  Catalog prefers a published binding and otherwise checks a retained deletion
  marker for the same principal, native namespace, and session ID. It also
  enforces explicit rejoining in the creation transaction. The original
  deleted entry keeps its product identity.
- **Pending inputs**: Catalog 104 moves original and edited input content into
  `external_inputs`. Queue edits use the same transaction boundary as taking
  work from the queue. The input key continues to identify the original
  receipt and the next execution reads the latest committed attachment set.
- **Connection events**: Host subscriptions receive input-scoped starts, items,
  interactions, usage and settlement through one event stream. Protocol
  adapters that still expose prompt callbacks feed the same stream through
  the compatibility boundary in `adapter.ts`.
- **Attention**. Catalog records active interaction IDs and kinds alongside turn state. A visible reply can produce completion activity, and an unexpected failure or interruption can produce error activity. Settlement from `stopping` preserves the existing attention cursor. Notices carry the current conversation title and original navigation identity alongside fixed status text.
- **Presentation**. Adapters retain protocol facts such as ACP locations and Codex patch and command metadata. The application-client read projection interprets each harness's tool names and derives display-only diffs for timelines, approval previews and exports. Exports read pages and stream original attachment bytes.
- **User workflows**. The composer shares its recipient picker, directed draft, handoff form and drafting controls with native conversations. The [Host handoff owner](../kernel/external-user-dispatch.ts) resolves the original location and submits through the selected recipient's ordinary creation and input owners. A timed or event follow-up retains its native Bot session as arrangement owner and uses the external turn ledger for delivery.
- **Executor sign-in**: Inspection combines executable detection with the latest authentication outcome for that launch identity. Authentication itself uses the original program on its execution Host.
- **Controlled file changes**: ACP writes use a file grant scoped to the
  original external conversation and transport. The native file transaction
  retains the original before-image and the confirmed after-image for the
  external execution. Files edited through direct CLI or shell access require
  separate checkpoint evidence for Recovery.
- **Terminal handoff**: The Catalog holds session ownership while the terminal
  owner runs the Agent's resume command. A managed Host resolves its installed
  executable, verifies the session and live directory, and returns the existing
  terminal protocol identity. An observer can reconnect to the same terminal
  and await its exit and writer release.
