# Model adapters

These modules implement `ModelProvider` for the native Agent runtime. They serialize conversation
context for the selected protocol, send requests and decode replies. The Host supplies model
configuration and credentials; the runtime owns conversation execution and tool admission.
[Runtime](../../../../../docs/runtime.md) · [Authentication](AUTH.md)

## Current protocol families

| Family | Adapter |
| --- | --- |
| OpenAI Responses | [responses.rs](responses.rs) |
| OpenAI Chat Completions | [chat.rs](chat.rs) |
| Azure OpenAI Responses | [azure.rs](azure.rs) |
| Anthropic Messages | [anthropic.rs](anthropic.rs) |
| Google GenerateContent and Vertex | [google.rs](google.rs) |
| Mistral Chat Completions | [mistral.rs](mistral.rs) |
| Codex Responses | [codex.rs](codex.rs) |
| Amazon Bedrock ConverseStream | [bedrock.rs](bedrock.rs), [aws_eventstream.rs](aws_eventstream.rs) |
| Pi message protocol | [pi_messages.rs](pi_messages.rs) |

The [base catalog](builtins.rs) defines built-in adapters and their options. Extensions can register
brokered adapters through [extensions.rs](extensions.rs).

## Reply and tool admission

Optional null fields and empty identity fragments are treated as absent; missing tool-call IDs receive
deterministic pairing IDs. Runtime admission validates each call against the declared tool directory.
A rejected identifiable call returns a `NotDispatched` result to the model while valid sibling calls
and reply text continue. Ambiguous pairing receives a whole-exchange correction. Three consecutive
rejected exchanges without a valid call or final answer end the Run. Protocol failures report safe
field diagnostics; connection and retry settings govern transport failures.

Complete calls are accepted when a provider uses `stop` or `end_turn` with tool calls. A length
cutoff can reject an incomplete call while preserving complete siblings. Content filtering blocks
calls. The decoder and admission owners define error routing in [providers](mod.rs) and
[execution.rs](../execution.rs).

### Failure routing by decoder and admission point

Addressable tool errors are returned as tool results. Ambiguous exchanges receive correction, while
invalid stream framing, unsupported protocol content and connection failures reach the user. Error
codes and handling are defined alongside each adapter and the runtime admission path.

## Brokered protocol implementations

A brokered adapter supplies serialization and parsing through a selected Host service. The native
transport owns HTTP and stream handling, and credentials remain with their owner. Brokered and
built-in adapters use the same runtime tool admission.

## Immutable request boundary

Requests are prepared from the admitted history, tools, configuration and selected protocol. Provider
continuation material such as signatures and opaque reasoning stays with its original compatible
connection. Portable text and tool exchanges can be projected to another provider. Unsupported media
is reported; text-only models receive a text representation of historical images.

[tool_schema.rs](tool_schema.rs) projects tool declarations into each model protocol, while the
original declaration remains the execution contract. Deferred tools are discovered through the
runtime's tool-disclosure interface. [Tool disclosure](../../../../../docs/runtime.md#tools-disclosure-capacity--execution-receipts)

## Dispatch and stream semantics

Credentials resolve immediately before dispatch. The transport applies Host network configuration
and the configured retry policy. Each protocol defines completion and usage behavior; absent usage
remains unavailable. The common SSE decoder supports fragmented events and UTF-8. Diagnostics
include safe codes, status and request IDs without prompt or credential contents.

## Family-specific reasons and limits

### Responses, Chat and Azure

Responses and Chat preserve their provider-specific continuation items. Responses and Azure support
configuring strict-mode field omission for endpoints that reject it. Azure uses the configured endpoint,
deployment and API version. Chat supports its configured reasoning details and compatible thought
signatures. [Responses](responses.rs) · [Chat](chat.rs) · [Azure](azure.rs)

### Anthropic and GenerateContent

Anthropic retains block and signature identity; subscription OAuth is an explicit configuration.
Google and Vertex use GenerateContent streams and retain model-scoped thought signatures. Their
credential paths are described in [AUTH.md](AUTH.md).

### Mistral and Pi messages

Mistral uses its Chat Completions protocol and adapts tool IDs and reasoning to that interface.
`pi-messages` implements Pi's message protocol. [Mistral](mistral.rs) · [Pi messages](pi_messages.rs)

### Codex SSE

Codex uses its Responses endpoint, configured account binding and SSE contract. Its supported request
options are defined by [codex.rs](codex.rs).

### Bedrock

Bedrock uses ConverseStream and AWS binary eventstream. The Host supplies bearer or AWS signing
credentials. [Bedrock adapter](bedrock.rs) · [eventstream decoder](aws_eventstream.rs)
