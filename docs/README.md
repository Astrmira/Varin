# Varin Engineering Documentation

For end-user setup and usage, start with [README.md](../README.md) and the [User Guides](../packages/docs/README.md).
For contributing and local setup, see [CONTRIBUTING.md](../.github/CONTRIBUTING.md) and [Development](development.md).

## Domain Guides

| Topic | Document |
| --- | --- |
| Process boundaries & state ownership | [architecture.md](architecture.md) |
| Native Agent runtime, Catalog, Run drivers, retry & deletion | [runtime.md](runtime.md) |
| Multi-agent collaboration, delegation & file handoff | [collaboration.md](collaboration.md) |
| Long-lived assistant (Varin Bot), coordination, group chats, memory & schedules | [bot.md](bot.md), [bot-appearances.md](bot-appearances.md) |
| External harnesses (Codex, Claude Code, Pi, ACP) | [external-agents.md](external-agents.md) |
| Proposed external Agent integration: native sessions, capabilities, input delivery, history and recovery | [External Agent integration design](design/external-agent-integration.md) |
| Files, attachments, browser resources, sources & recovery | [resources.md](resources.md) |
| Context preparation, retrieval, materials & knowledge | [retrieval.md](retrieval.md) |
| Workbench shells, profiles, documents & editor chrome | [workbench.md](workbench.md) |
| Proposed device pairing, self-hosted server login and mobile reconnection | [Mobile device connections design](design/mobile-device-connections.md) |
| Proposed cross-network peer connections and the public relay for self-hosted Varin | [Peer connectivity design](design/peer-connectivity.md) |
| Office reading, Agent edits, conversion & review | [Office in the workbench](workbench.md#office-documents), [Office format owner](../packages/web/application-host/lib/office/DOCUMENTATION.md) |
| Interactive chat content, HTML artifacts & quoting | [interactive-content.md](interactive-content.md) |
| Extension contracts, plugin center & runtime composition | [extensions.md](extensions.md) |
| Trust boundaries, auth & privilege limits | [security.md](security.md) |
| Local dev, build graph & verification | [development.md](development.md), [performance.md](performance.md) |
| Proposed resource optimizations and rollout | [Host, kernel, client and distribution design](design/resource-optimization.md) |
| Real-environment acceptance checklist | [runtime-acceptance.md](runtime-acceptance.md) |
| Deployment, managed hosts, parking, reverse proxy, backup, themes & extension authoring | [ops/README.md](ops/README.md) |

## Source-Adjacent Module Docs

Module-level invariants and code entrypoints live next to their code:

- **Rust kernel**: [kernel/README.md](../kernel/README.md), [varin-runtime](../kernel/crates/varin-runtime/README.md), [providers](../kernel/crates/varin-runtime/src/providers/README.md), [varin-computer-windows](../kernel/crates/varin-computer-windows/README.md)
- **Application Host**: [kernel adapters](../packages/web/application-host/lib/kernel/DOCUMENTATION.md), [Host service owners](../packages/web/application-host/lib/HOST-SERVICES.md), [bots](../packages/web/application-host/lib/bots/DOCUMENTATION.md), [external-agents](../packages/web/application-host/lib/external-agents/DOCUMENTATION.md), [extensions](../packages/web/application-host/lib/extensions/DOCUMENTATION.md), [documents](../packages/web/application-host/lib/documents/DOCUMENTATION.md), [workspace](../packages/web/application-host/lib/workspace/DOCUMENTATION.md), [projects](../packages/web/application-host/lib/projects/DOCUMENTATION.md), [conversation-organization](../packages/web/application-host/lib/conversation-organization/DOCUMENTATION.md), [models](../packages/web/application-host/lib/models/DOCUMENTATION.md), [credentials](../packages/web/application-host/lib/credentials/DOCUMENTATION.md), [knowledge](../packages/web/application-host/lib/knowledge/DOCUMENTATION.md), [memory](../packages/web/application-host/lib/memory/DOCUMENTATION.md), [mcp](../packages/web/application-host/lib/mcp/DOCUMENTATION.md), [computer](../packages/web/application-host/lib/computer/DOCUMENTATION.md), [external-access](../packages/web/application-host/lib/external-access/DOCUMENTATION.md), [ui-auth](../packages/web/application-host/lib/ui-auth/DOCUMENTATION.md)
- **Client & UI**: [application-client](../packages/application-client/README.md), [protocol](../packages/protocol/README.md), [ui](../packages/ui/DOCUMENTATION.md), [electron](../packages/electron/README.md), [mobile](../packages/mobile/README.md)
- **Extensions**: [extension-contract](../packages/extension-contract/README.md), [extension-host](../packages/extension-host/README.md), [extension-sdk](../packages/extension-sdk/README.md)

Code, schemas, tests and package scripts are the executable truth; historical designs and migration logs remain in Git.
