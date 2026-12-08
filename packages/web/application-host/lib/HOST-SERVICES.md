# Application Host service owners

Each service lives with its data, operations and lifecycle. Native Thread adapters in
[kernel/](kernel/DOCUMENTATION.md) supply the original Catalog invocation, Source, Run and Operation authority.
The Application Host assembles these services and stops producers before releasing their receipt owners.

Read [architecture](../../../../docs/architecture.md), [resources](../../../../docs/resources.md),
[retrieval](../../../../docs/retrieval.md) and [runtime](../../../../docs/runtime.md) for the
cross-cutting contracts.

## Component map

| Responsibility | Implementation |
| --- | --- |
| Fixed source preparation, materialization and integration | [`workspace/working-state/`](workspace/working-state) |
| Quick investigation admission and profile configuration | `kernel/thread-collaboration.ts`, `kernel/child-profiles.ts` |
| URL discovery/fetch, scholarly records and original material | [`web-search.ts`](search/web-search.ts), [`web-fetch.ts`](web-acquisition/web-fetch.ts), [`research-search.ts`](search/research-search.ts), [`web-materials.ts`](materials/web-materials.ts) |
| PDF/document views and material collections | [`document-reading.ts`](materials/document-reading.ts), [`document-material.ts`](materials/document-material.ts), [`material-collections.ts`](materials/material-collections.ts) |
| Editable Office packages and actual rendering | `office/`, `kernel/office-runtime.ts`, `kernel/binary-file-owner.ts` |
| Built-in browser capability and native page owner | `kernel/browser-runtime.ts`, Electron `browser-owner.ts` |
| Research attempt orchestration and fixed input | [`experiments.ts`](research/experiments.ts), [`experiment-workspace.ts`](research/experiment-workspace.ts), [`experiment-backend.ts`](research/experiment-backend.ts) |
| Machine commitments and observations | [`resources.ts`](research/resources.ts), [`gpu-resources.ts`](research/gpu-resources.ts) |
| Environment forwarding | [`environment-forwards.ts`](workspace-forwards/environment-forwards.ts), [`environment-forward-server.ts`](workspace-forwards/environment-forward-server.ts) |
| Managed Source and MCP dispatch | [Host Source assembly](resource-nodes/host-source-services.ts), [request and observer lifecycle](resource-nodes/managed-resource-target.ts), [`managed-source-service.ts`](resource-nodes/managed-source-service.ts), [`managed-mcp-service.ts`](mcp/managed-mcp-service.ts) |
| Product settings actions | [`settings-service.ts`](settings/settings-service.ts), [`settings-actions.ts`](settings/settings-actions.ts) |
| Network target/proxy/redirect policy | [`egress.ts`](egress/egress.ts) |

The Host assembles these owners. Source identity, execution placement and navigation project are
separate selections. Outbound requests use the executing Host's network and its
[egress policy](egress/egress.ts).

## Files, sources and processes

[Documents](documents/DOCUMENTATION.md) coordinates editor buffers and disk changes through Rust
Storage. [Recovery](recovery/DOCUMENTATION.md) owns affected-file recovery. The
[process](process/DOCUMENTATION.md) and [terminal](terminal/DOCUMENTATION.md) owners provide process
execution and output. Host shutdown order is defined in [host-resources.ts](host-resources.ts).

## Retrieval and materials

[Search](search/DOCUMENTATION.md), web acquisition and the material owners provide web, scholarly,
PDF and Office content to Agents. Material snapshots retain the source bytes and are shared through
explicit access. Quick retrieval uses the native Agent runtime; formal research uses the collaboration
and research services. See [retrieval](../../../../docs/retrieval.md).

## Research jobs

[Experiments](research/experiments.ts) owns research attempts, execution, logs and artifacts. Jobs
can outlive the Run or view that started them. Access follows the admitted task family and Source.

## Service-forward ownership

[Environment forwards](workspace-forwards/environment-forwards.ts) provide a local listener for a
service on the selected Host. The listener belongs to the work that opened it; closing the forward
closes the listener and streams. The remote service retains its own lifetime.

## Related domain owners

Bot profiles and lifecycle live in `bots/`, while Catalog owns their native Thread entries and
execution. Sleep, wake, deletion and Computer cleanup retain their actual stop/receipt obligations.
[Memory](memory/DOCUMENTATION.md) owns notes and Bot knowledge; [Computer](computer/DOCUMENTATION.md)
owns desktop assignments. Catalog owns follow-up definitions, occurrences, waits and ingress; Host
observers described in [kernel adapters](kernel/DOCUMENTATION.md) are transient subscriptions.

## Settings self-control

`settings_search`, `settings_read`, `settings_update` and `settings_action` let an Agent discover
and change settings through their existing owners. Permissions govern which fields and actions are
available; credentials remain with their owner. Saved configuration applies to future work, while an
active request keeps its admitted settings. The response reports the actual saved value and any
conflict or owner error. Bot profile and current conversation model settings have their respective
profile and conversation scopes. See [settings-service.ts](settings/settings-service.ts).
