# Host adapters for the Rust kernel and Agent runtime

This directory connects Application Host services to the private Rust kernel. Rust owns the native
Catalog, Storage, processes and execution; Host services provide models, credentials, Documents,
MCP, extensions and other domain capabilities. [Architecture](../../../../../docs/architecture.md) ·
[Runtime](../../../../../docs/runtime.md) · [Resources](../../../../../docs/resources.md)

## Resource-only assembly

[host-resource-owners.ts](host-resource-owners.ts) assembles local resource owners. A standalone
[Resource Node](../../resource-node.ts) exposes admitted file, process and compute resources to a
paired Host. [Deployment](../../../../../docs/ops/cloud-deployment.md#resource-node-docker-composeresource-nodeyml)

## Transport and authority

[kernel-client.ts](kernel-client.ts), [kernel-launch.ts](kernel-launch.ts) and
[kernel-transport.ts](kernel-transport.ts) launch and connect to the kernel. The private wire is
produced from [schema.json](../../../../../kernel/protocol/schema.json). Reverse calls route to the
Host's registered owners; their permissions follow the admitted caller and resource.

## Source and file adapters

[native-workspaces.ts](native-workspaces.ts), [storage-adapter.ts](storage-adapter.ts),
[file-resource-backend.ts](file-resource-backend.ts) and [kernel-recovery-store.ts](kernel-recovery-store.ts)
connect workspace, file and recovery operations to Rust. [thread-sources.ts](thread-sources.ts) and
[source-launch.ts](source-launch.ts) prepare the Source selected for a conversation. File operations
use their selected location or admitted Source. [File sources](../../../../../docs/resources.md#source-selection--multi-location-execution)

## Native Thread admission and product views

[thread-routes.ts](thread-routes.ts) authorizes native conversation requests;
[thread-adapter.ts](thread-adapter.ts) provides views and history. [event-hub.ts](event-hub.ts)
serves observations. [THREADS.md](THREADS.md) describes the user-facing conversation operations.

[thread-collaboration.ts](thread-collaboration.ts), [child-profiles.ts](child-profiles.ts) and
[code-exchange.ts](code-exchange.ts) prepare delegated work and integrate results through the
existing Source, Documents and Recovery owners. [Collaboration](../../../../../docs/collaboration.md)

## Model, tool and extension bridges

[tool-bridge.ts](tool-bridge.ts), [extension-tool-owner.ts](extension-tool-owner.ts) and
[nested-tool-owner.ts](nested-tool-owner.ts) bind calls to the admitted Run and its capabilities.
[model-references.ts](model-references.ts) resolves conversation-scoped references through Catalog.
A branch can hold six script environments; the user can close one to open another.
[Script runtime](../../../../script-runtime/README.md) · [MCP](MCP.md)

## Existing domain consumers

| Domain | Entry | Owner |
| --- | --- | --- |
| Personalization and Bot memory | [memory-owner.ts](memory-owner.ts), [bot-memory-owner.ts](bot-memory-owner.ts) | Personalization and KnowledgeStore |
| Plans | [plan-owner.ts](plan-owner.ts), [plan-service.ts](plan-service.ts) | KnowledgeStore |
| Source queries and language | [source-query-service.ts](source-query-service.ts), [language-owner.ts](language-owner.ts) | Source, compute and language service |
| Web and documents | [web-runtime.ts](web-runtime.ts), [document-sources.ts](document-sources.ts) | Material and document owners |
| Research | [research-runtime.ts](research-runtime.ts) | Experiment service |
| Computer and scripts | [computer-runtime.ts](computer-runtime.ts), [script-runtime.ts](script-runtime.ts) | Computer and script owners |
| Schedules | [schedule-tool-owner.ts](schedule-tool-owner.ts), [managed-schedule-service.ts](managed-schedule-service.ts) | Calendar and Source Host scheduler |
| Recovery | [managed-recovery-service.ts](managed-recovery-service.ts), [integration-tool-owner.ts](integration-tool-owner.ts) | Recovery and Integration |

## Managed Source consumers

Managed operations run against their selected target Host and Source. The target checks the paired
client's permissions and owns its file, process, MCP, research, schedule and recovery operations.
Cross-Host recovery coordinates the participating owners. [Recovery](../recovery/DOCUMENTATION.md)

## Follow-ups, composer workflows and organization

Catalog owns follow-up definitions and deliveries; Host adapters observe their sources. Conversation
export, quoting, user-authored dispatch and external-conversation handoff use their existing conversation
owners. [thread-export.ts](thread-export.ts) · [thread-quotes.ts](thread-quotes.ts) ·
[external-user-dispatch.ts](external-user-dispatch.ts) · [Conversation organization](../conversation-organization/DOCUMENTATION.md)
