# Host MCP service

The Application Host's `McpAuthority` owns MCP server configuration, credentials, discovery and
connections. Compatible consumers can share an instance. Rust Catalog owns conversation Operations,
Tasks and their results. [MCP runtime](../kernel/MCP.md) describes the conversation-facing tools.

## Component map

| Responsibility | Entry |
| --- | --- |
| Server definitions and policy overrides | [configuration.ts](configuration.ts), [settings.ts](settings.ts) |
| Configuration file edits | [config-text-file-editor.ts](config-text-file-editor.ts), [revisioned-text-file-editor.ts](revisioned-text-file-editor.ts) |
| Scope, connections and leases | [authority.ts](authority.ts), [connection.ts](connection.ts), [directory.ts](directory.ts) |
| Protocol and transports | [client.ts](client.ts), [transport.ts](transport.ts), [protocol.ts](protocol.ts) |
| OAuth and model-account references | [auth.ts](auth.ts) |
| Tasks, interactions and subscriptions | [tasks.ts](tasks.ts), [interactions.ts](interactions.ts), [resources.ts](resources.ts) |

## Sources, trust and identity

The Host reads `VARIN_DATA_DIR/mcp.json`, configured external sources and a trusted project's
`.mcp.json`. External sources are read in order, then Host definitions and the trusted project can
replace a complete same-name definition. `mcpPolicies` controls
per-server enablement and exposure. Project configuration cannot select a user's model account or
Host credential reference. Settings displays the source of each definition and saves edits to the
selected file. Invalid definitions report errors while valid servers remain available.

An instance is scoped to its Host, configuration, environment and account. Compatible consumers share
it unless session isolation is configured. Settings can connect, disconnect and authenticate its own
view without disconnecting other consumers. Idle retention can be configured per server.

## Preparation and four independent directories

The MCP client supports stdio and Streamable HTTP. After connecting, tools, resources, resource
templates and prompts load independently. Settings displays their readiness and errors. Offline
discovery can use a cached directory; executing a tool requires the live server and its current schema.

## Tool schemas and exposure

Tools can be direct, deferred, codemode or hidden. The original server schema is used to validate
calls; the model-facing schema presents the parameters it can supply. Tool metadata describes a
capability and the permission policy controls its use. Server-supplied text remains external data.

## Authentication, disconnect and recovery

MCP settings supports configured credentials and OAuth, including installed integration listings.
Credential values remain with the credential owner; settings and Agent reads expose their presence.
Authentication headers are scoped to their configured origin. An expired session is reported and a
later call can reconnect. Task and resource subscriptions can outlive the view that started them;
connection loss is recorded as an observation gap.

Server-initiated forms, URL requests and sampling are presented through the conversation interaction
owner. [Runtime MCP](../kernel/MCP.md) describes these interactions and the user review steps.
