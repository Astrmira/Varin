# MCP capabilities

The Application Host's [McpAuthority](../mcp/DOCUMENTATION.md) owns MCP configuration,
credentials, connections and tool catalogs. This adapter makes those capabilities available to
native conversations through the existing Catalog and invocation owners.

## Preparation and frozen identity

Launch preparation uses the admitted Source and execution directory. Direct dependencies are
prepared for the Run; deferred servers connect when named in `mcp_discover`. Discovery can list
configured servers without connecting, search cached descriptions, and return a tool's full schema.
A server must be prepared before its tools can execute. Connection and preparation errors identify
the server and stage. OAuth is handled by the credential owner.

Direct tools are exposed to the model directly. Deferred tools use `mcp_discover` and `mcp_call`;
scripts use the same tools through nested invocation. Tool descriptions and remote annotations are
data, not permissions. See [MCP authority](../mcp/DOCUMENTATION.md) for configuration and connection behavior.

## Execution and permission

The Host prepares project trust and MCP settings for the admitted Source. Calls use the shared
permission policy. An approval request identifies the server, tool and arguments and is presented
in the conversation. The permission applies to its admitted scope; tool availability does not grant
access to other resources. The MCP owner and policy are checked before execution.

## Resources, prompts and explicit output

`mcp_list_resources`, `mcp_read_resource`, `mcp_list_prompts` and `mcp_get_prompt` use the selected
server's negotiated services and permission policy. Resource URIs address that server. Results
preserve their metadata and expose text, images and audio through the ordinary tool-output and media
owners. Resource links are data and are not fetched automatically.

## Cancellation, results and lifetime

An MCP error response is presented with its content. A call whose external outcome is unknown remains
available for reconciliation. Run and connection lifetimes are owned by the existing MCP authority.

## Negotiated durable Tasks

When a server supports MCP Tasks, `mcp_start_task` starts a supported tool as a durable job.
`mcp_task_get`, `mcp_task_wait` and `mcp_task_cancel` operate on the accepted local operation and its
original server. Users can inspect results after the initiating Run finishes. Ordinary MCP calls keep
their normal request semantics when Tasks are unavailable.

## Reviewed server-initiated form and URL requests

Supported servers can request form input or present a URL during a call or accepted Task. The
conversation shows the request and its server; the user supplies the response or opens the URL.
Opening a URL and the server's completion notification are separate events. The Host keeps these
interactions scoped to their originating client and operation.

### Reviewed isolated sampling

An MCP server can request a model sample when its connection supports sampling. The user reviews the
request and selects a model, then reviews the generated output before it is returned. The sample runs
in its own context and does not import the conversation's history, tools or memory. Its usage belongs
to the originating work. Text and image input and text output are supported.

### Error-source URL requirements

URL requirements returned by an MCP error are shown for user review alongside the original error.
The user can open the URL and inspect its status through the existing interaction view.

## Resource observers

`mcp_subscribe_resource` and `mcp_unsubscribe_resource` manage resource notifications for the
selected server and URI. Authorized updates enter the conversation as passive environment input.
Subscriptions share the underlying connection when appropriate and retain their own operation
identity. A connection loss is shown as an observation gap; a later subscription starts a new interval.
