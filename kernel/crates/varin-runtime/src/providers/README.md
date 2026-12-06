# Model adapters

These modules implement the Agent runtime's `ModelProvider` boundary. They serialize immutable
semantic history, execute one request, parse protocol events and preserve continuation originals.
They do not own a conversation loop, tool authorization or a credential store. The default product
runtime uses this native path; see [runtime ownership](../../../../../docs/runtime.md).

The native base catalog is declared in [builtins.rs](builtins.rs) and validated by its family-specific
options. Reviewed Host model contributions register [brokered codecs](extensions.rs) into the same
[ModelAdapterRegistry](registry.rs). The trusted Host [model catalog](../../../../../packages/web/application-host/lib/kernel/model-authority.ts)
prepares the selected implementation and endpoint.
The renderer chooses registered model IDs, not arbitrary endpoints or auth headers.

Channel-specific request behavior is selected explicitly in frozen model options. The OpenCode
profile in [request_profile.rs](request_profile.rs) derives its headers at dispatch from the original
request and its Catalog-owned branch/workspace context. Sessions survive subsequent Runs; auxiliary
purposes have separate stable scopes. Ordinary connections do not acquire vendor headers, and
metadata is not inserted into prompts or tool declarations. A projectless request omits the project
header. Host directory refreshes cannot retarget an accepted connection.

## Current protocol families

| Family | Adapter and important protocol boundary |
| --- | --- |
| `openai-responses` | [responses.rs](responses.rs): complete Responses events and original encrypted/reasoning items |
| `openai-completions` | [chat.rs](chat.rs) reads one choice and keeps trailing usage through `[DONE]`. After the first chunk establishes a nonempty response ID, missing and empty IDs inherit it. A different nonempty ID fails the stream. |
| `azure-openai-responses` | [azure.rs](azure.rs): distinct continuation family, explicit deployment and API version |
| `anthropic-messages` | [anthropic.rs](anthropic.rs): validated block order/types and retained signed/server-tool originals |
| `google-generative-ai`, `google-vertex` | [google.rs](google.rs): GenerateContent, ordered thought signatures, paired function names/IDs |
| `mistral-conversations` | [mistral.rs](mistral.rs): the configured SDK family's `/v1/chat/completions` protocol |
| `openai-codex-responses` | [codex.rs](codex.rs): Codex-specific SSE body/headers and bound account identity |
| `bedrock-converse-stream` | [bedrock.rs](bedrock.rs), [aws_eventstream.rs](aws_eventstream.rs): AWS binary eventstream and ConverseStream |
| `pi-messages` | [pi_messages.rs](pi_messages.rs): the locked Pi message HTTP protocol, without a Pi AgentSession/loop |

These are concrete adapters, not aliases for one generic OpenAI-compatible body. Protocol fixtures
and loopback tests do not establish parity with every service option or live account.

## Reply and tool admission

Stream decoders treat absent and null optional fields alike. Empty optional identity fields can be
filled by later fragments. A completed call with an omitted ID gets a deterministic local pairing ID.
Function argument objects keep their own null values. The model's declared tool directory is checked
once by `validate_model_items` against the frozen request. The empty schema version denotes a call
that has not passed this check.

A rejected call gets a durable `NotDispatched` receipt in the transaction that commits the model
reply. The batch still contributes its text and each tool result to the next request. Recovery reads
the receipt through the regular tool-batch ledger. Chat and Responses use string argument fields and
can replay the original text. Adapters with object argument fields use an empty object when the
original cannot be represented there. The next model request includes a short argument preview
in the failure result. That projection leaves the stored receipt intact. A completed
reply with ambiguous pairing uses an environment correction. Its original output stays in the
model receipt and the next request receives the correction. A conversation Run stops after three
consecutive rejected exchanges without a valid call or final answer.

Protocol failures keep the original code and safe field evidence where available. Field evidence
uses a JSON path, the shape of the value, and a bounded value for short enum fields. Request IDs use
the existing transport projection. Diagnostic text never includes provider-supplied instructions.
The existing retry policy handles transport failures and user-defined code rules.

### Failure routing by decoder and admission point

| Owner and previous error codes | Handling |
| --- | --- |
| Chat and Mistral `unsupported_tool_type`, `invalid_tool_arguments`, `incomplete_tool_call` | Reject the addressed call. A length cutoff can still leave earlier calls complete. Normalize the call envelope for string-argument history and pair it with its receipt. |
| Chat `invalid_tool_call`, `conflicting_tool_id` | Synthesize missing IDs. Reject a missing name on the addressed call. Invalid tool list or index is a protocol failure. Conflicting IDs for one slot and duplicate IDs across slots leave ambiguous pairing. |
| Chat `empty_initial_chat_response_id`, `invalid_chat_response_id`, `conflicting_response_id`, `missing_stop_reason`, `unsupported_stop_reason`, `unsupported_multiple_choices`, `invalid_event_order`, `invalid_provider_role`, `invalid_content_delta`, `invalid_reasoning_details`, `invalid_thought_signature`, `conflicting_thought_signature`, `invalid_provider_event`, `unsupported_content_delta` | Protocol failure with no dispatch from this reply. Retain field diagnostics for decoded fields without storing argument values in the diagnostic. |
| Responses, Azure Responses and Codex `invalid_tool_arguments`, `incomplete_tool_call` | Reject the addressed call. A completed call survives a length cutoff elsewhere in the reply. Replay the arguments string and the paired failure result. |
| Responses `duplicate_responses_stream_tool_call`, `duplicate_responses_terminal_tool_call`, `conflicting_responses_tool_call` | Whole-exchange correction when separate calls or restatements cannot be paired. An identical terminal restatement is a single call. |
| Responses `conflicting_provider_item`, `incomplete_provider_item`, `invalid_provider_item`, `invalid_provider_event`, `invalid_event_order`, `incomplete_response` | Protocol failure for contradictory items, incomplete non-tool items, invalid framing or unsupported terminal status. |
| Anthropic `invalid_tool_arguments`, `incomplete_content_blocks` | Client tool input can be rejected and replayed with an object. At the length limit, an unfinished client tool block becomes an unexecuted call. Unfinished non-tool blocks and malformed provider-managed tool payloads remain protocol failures. |
| Anthropic `missing_stop_reason`, `unsupported_stop_reason`, `invalid_event_order`, `invalid_provider_event`, `unsupported_content_delta`, `invalid_content_delta`, `invalid_provider_item` | Protocol failure for invalid message or block events or an unsupported stop reason. |
| Gemini and Vertex `unsupported_function_streaming`, `invalid_tool_arguments`, `incomplete_tool_call`, `invalid_tool_call` | Reject a partial or malformed addressed call, preserve complete siblings, and synthesize absent IDs. Duplicate IDs are an exchange failure. The adapter translates a native `STOP` with function calls into a tool-call completion. |
| Gemini and Vertex `invalid_google_stream`, `conflicting_response_id`, `unsupported_multiple_choices`, `invalid_event_order`, `invalid_provider_role`, `invalid_provider_item`, `provider_finish_error`, `invalid_provider_event`, `provider_tool_rejected`, `unexpected_tool_call` | Protocol failure for framing, identity, shape and unsupported status. The provider's malformed-call and unexpected-call terminal statuses allow a whole-exchange correction because there is no addressed call to answer. |
| Bedrock `incomplete_tool_call`, `invalid_tool_arguments` | Reject the addressed incomplete or malformed block, retain usage and valid siblings, and replay arguments as an object. |
| Bedrock and AWS `invalid_bedrock_event`, `unsupported_bedrock_block`, `unsupported_bedrock_delta`, `unsupported_bedrock_stop`, `unsupported_bedrock_event`, `invalid_eventstream`, `event_budget_exceeded` | Protocol failure for invalid sequence, shape, terminal state or binary framing. |
| Pi `invalid_pi_messages_event`, `unsupported_pi_messages_event`, `pi_messages_error` | Protocol failure for invalid event sequencing and non-tool blocks. An unfinished addressed tool has a receipt. Duplicate or conflicting call identities use exchange feedback. |
| All native decoders `provider_error` or provider-supplied error code, `provider_tool_rejected` | Provider errors use safe protocol diagnostics. Recognized provider tool rejection uses exchange feedback with a safe tool name, including the existing HTTP tool-rejection case. |
| SSE and brokered decoders `invalid_sse_utf8`, `sse_event_budget`, `invalid_event_json`, `model_adapter_result`, `model_adapter_continuation`, `incomplete_stream` | Protocol failure. The broker publishes semantic events. Runtime admission still owns all executable call decisions. |
| Transport and adapters `stream_interrupted`, `transport_error`, `transport_setup`, `invalid_content_type`, `unsupported_transport`, `invalid_header`, `http_*` | Existing transport retry and end-user connection diagnostics. Format failures do not trigger an automatic retry under the default policy. Cancellation stays a control outcome. |
| Selection and request construction `invalid_azure_configuration`, `invalid_azure_endpoint`, `azure_api_version_conflict`, `invalid_google_endpoint`, `model_connection_invalid`, `invalid_max_tokens`, `invalid_tool_schema`, `unsupported_provider`, `provider_family_mismatch`, `model_adapter_*`, `invalid_codex_snapshot` | Report model or codec configuration failure. The runtime has no completed reply to correct. |
| Request replay `unsupported_media`, `unsupported_system_content`, `unsupported_mid_conversation_system`, `invalid_history_pairing`, `invalid_opaque`, `opaque_version`, `missing_opaque` | Report the request-encoding failure. The provider has received no new tool call. |
| Credentials `credential_required`, `credential_unavailable`, `invalid_credential_header`, `unknown_credential_ref`, `credential_channel_*`, `credential_scope_changed`, `credential_binding_required`, `invalid_credential_scope`, `codex_credential_binding_required`, `bedrock_authentication_required`, `host_credential_failed`, `worker_required` | Existing owner and credential flow. A missing credential is a user setup problem. |
| Runtime admission `unknown_tool_schema`, `tool_not_declared`, `stale_tool_schema`, `invalid_tool_arguments`, tools disabled | A paired call gets its own `NotDispatched` result. An empty version becomes the frozen version only after admission. |
| Runtime response `invalid_provider_item`, `provider_family_mismatch`, `duplicate_tool_call_id`, `invalid_model_exchange` | Invalid provider provenance fails the protocol. Ambiguous identities and a tool-call finish without calls get a whole-exchange correction. A content filter blocks any calls. |

When a provider ends a complete response with `stop` or `end_turn` and tool calls, runtime uses
the returned calls to continue the exchange. The same admission rules apply to each call. An
output length limit still permits complete sibling calls, and content filtering blocks dispatch.

## Brokered protocol implementations

`BrokeredModelAdapter` invokes a fixed Host service pin for typed serialization and parsing while
`Connection`/`HttpTransport` retain HTTP dispatch, SSE framing and cancellation. The original
`RequestView` IDs, `ProviderEvent` values, usage receipts and request ledger remain authoritative.
The callback receives no credentials. A missing terminal protocol fact is an incomplete stream,
not a retry instruction. The current cross-process contract is chat over SSE, not a claim of binary
protocol or auxiliary-operation support.

A runtime binding ID selects the actual pinned worker. A separate content identity covers the
verified artifact/composition and adapter metadata, so an identical implementation can be rebound
after process restart without accepting changed code. Captured selections retain the original Rust
composition before admission. Replacing an unrelated provider reuses unchanged adapter registrations.
Explicit revocation forwards cancellation through the original token. The callback bridge must await
actual response or worker exit before claiming drain; a cancelled observer cannot release the original
request or turn unknown usage into zero. The Host also drains pins when a kernel epoch disconnects,
without depending on static Rust destructors during process exit.

## Immutable request boundary

OpenAI Responses (including Azure/Codex) and Chat Completions receive a plain object
parameter root. `tool_schema.rs` collects fields from root unions, intersections and
local references; only requirements common to alternative branches become globally
required. Root `oneOf`/`anyOf`/`allOf`/`enum`/`const`/`not` are omitted from this model-facing
projection because the API rejects them even with `strict: false`. Nested field schemas
and definitions remain. The original frozen declaration and discovery documentation
retain all constraints, and tool execution validates that original contract. Other
protocol families keep their original root alternatives.

`ModelProvider::serialize(view, reuse)` returns [RequestBody](../request_body.rs), containing no
credentials. Same-family/version originals are replayed only under the same nonempty trusted
connection identity and applicable model constraints. Cross-family projection drops provider-only
items but rebuilds portable text and complete client-tool exchanges. Signatures, citations and
encrypted reasoning are never flattened into invented ordinary text. Attachments must already be
materialized; unsupported media/protocol combinations fail explicitly. For a model explicitly configured
as text-only, `input_projection.rs` replaces historical and tool-result images with a short text marker
in the outgoing view. Original history and stored media remain intact. Changed items discard their opaque
wire representation and retain tool receipt/pairing data. Their derived Arc identities are reused by the
original request compile holder. New user image attachments are checked separately at Host admission.

Responses, Azure and Codex reuse independent item fragments and tool schemas from the original Run
worker's latest-only holder. Codex also reuses the joined instructions fragment only for its exact
ordered system-item sequence. The actual adapter lease, configuration/schema/model/connection,
checkpoint and immutable item identities govern reuse. Preview has no holder. Chat, Anthropic,
Google/Vertex, Mistral, Bedrock and Pi retain complete encoded message groups. Group keys include
the actual ordered sources and opaque projection, with original call dependencies for results and
Mistral's request-wide wire-ID allocation. System items keep each protocol's placement and grouping.
Only the latest request's groups survive; appending to a group rebuilds it without rebuilding earlier
groups. Pi's nested context carries these fragments through final serialization without a parsed copy.

Every call validates the pinned adapter. Outer options finish before final bytes freeze. One raw JSON
allocation is shared with HTTP and Bedrock signing; ContentStore retains/reopens those same bytes,
including valid noncanonical JSON. No transport may reserialize the body after signing. Retained
fragments plus a complete wire buffer still cost memory; vector scans, final assembly, durable
encoding/hashing and media work remain. This is local reuse, not remote incremental transmission.

Tool parameter projection is shared by the built-in protocols in [tool_schema.rs](tool_schema.rs).
The common input projection first selects the fixed model interface when native disclosure
gateways are present. Common file, code, execution, collaboration, conversation, web and image
tools are declared directly, including tools implemented by extensions. The disclosure index
contains only deferred categories; exact-name documentation reads can also describe a common tool.
MCP keeps its owner's exposure selection: admitted MCP entrypoints and direct tool declarations
remain visible. Deferred server tools are discovered through `mcp_discover` and called through
`mcp_call`, without a second discovery layer or adding declarations after discovery.
Deferred schemas stay in the original request binding for execution and
enter conversation history only as `tool_describe` results. Those results include an invocation
envelope and whether the function was declared. Deferred targets must be called through the
registered `tool_invoke` function. Both protocol decoding and final model-output validation reject
direct calls outside the declared interface, including calls from brokered adapters. The gateway
resolves the target against the complete frozen directory and retains its original validation and
authorization. Unavailable targets and stale version references fail without executing the target.
Built-in and brokered adapters see
the same projection. Hidden catalog changes do not change the provider tools or encoder reuse
key; the original generation and endpoint pins remain authoritative. Gateway recognition uses
its callable contract, so a retained description from before a wording change keeps the projection
active and preserves its original text. Auxiliary jobs without the
gateways retain their explicitly selected tool interface.
Research services remain deferred and executable in general work focus; Host-selected research
focus marks their frozen metadata `always_declared`. Restoring a binding preserves that selection.
The declaration projection and encoder reuse key apply the same selection.

`output_preview.rs` budgets the body display while preserving JSON objects and complete array
records. Long strings/logs receive UTF-8 head/tail previews with line boundaries where possible.
Additional continuation text identifies each omitted OutputBody pointer and its retained
`read_thread` output range. Original receipts/media remain in their owner. Explicit file ranges,
process pages and retained-output pages bypass further previewing, including wrapped calls.
Immutable projections are reused; no inference pass summarizes or rescans previous output.
Object unions and local references receive an explicit object root; constants become typed singleton
enums. Alternatives, definitions, required fields and ordinary example/default data stay intact.
The original declaration and its version remain the execution validator's authority. Explicit nonobject
parameter schemas fail locally with the tool name before HTTP dispatch. Projection uses the existing
configuration-fragment holder, so unchanged tools are not recompiled for every model step.

## Dispatch and stream semantics

[Connection and transport](mod.rs) resolve the credential reference immediately before dispatch via
`CredentialResolver`. Production uses the [Host authority](AUTH.md); the explicit environment resolver
only maps trusted references to configured environment/header bindings and performs no OAuth flow.
Header values never enter snapshots, histories, public events or Debug output.

`ReqwestTransport` lazily creates a persistent TLS client and Tokio I/O executor per transport instance;
production bindings share the default instance/pool. Requests have independent cancellation/futures.
A trusted ClientBuilder supplies proxy/DNS/certificate policy. Redirects and automatic retries are
disabled. No default generation deadline is imposed here; configured deadlines and cancellation are
separate controls. Synchronous execution belongs on a worker; an async-runtime caller receives
`worker_required` rather than blocking that runtime.

SSE supports fragmented UTF-8, CR/LF/CRLF, multiline data, comments and an initial BOM, with a
configurable event memory budget. Each family supplies its terminal rule, and the HTTP transport
returns when the decoder signals completion. Error messages are sanitized
because remote bodies may echo prompts or credentials. Safe machine codes, HTTP status, request IDs
and numeric Retry-After remain available.

Raw usage and normalized actual/estimated/missing measurements remain distinct. Absent measurements
are not synthetic zero. The adapter declares its transcript grouping and complete-input interpretation
for request-budget calibration; that estimate does not alter usage receipts or pricing.

## Family-specific reasons and limits

### Responses, Chat and Azure

Responses preserves original output items for same-connection continuation. Chat preserves one full
assistant wire message while retaining semantic calls for cross-family replay, avoiding duplicate calls.
`legacy_max_tokens`, stream usage and reasoning choices are explicit configuration, and unsupported
vendor deltas fail rather than disappearing.
The `reasoningDetails` Chat option accepts structured reasoning deltas for Cline-compatible services;
encrypted fragments remain opaque and replay under the original connection identity. Chat preserves
Google-compatible tool `extra_content.google.thought_signature` values atomically: identical repeats
are accepted, while malformed or conflicting values fail. Signed messages use a model-bound v2 opaque
envelope; changing model or connection drops that original and rebuilds portable text/tool calls.
Unsigned v1 messages retain same-connection cross-model replay behavior. The Mistral encoding explicitly rejects
this signed extension rather than rewriting its signed tool IDs.
Responses, Azure and Codex default to `strict:false` for ordinary function tools. Responses and Azure
alone accept `protocol.supportsStrictMode:false` to omit the field for compatible endpoints that reject
it; this does not enable strict schemas or relax execution validation. Tool declarations can have optional
fields and full JSON Schema alternatives; server normalization must not turn omitted
fields into required nullable values. Invocation validation remains with the original tool owner. See
the [function-calling contract](https://developers.openai.com/api/docs/guides/function-calling#strict-mode).
Chat sampling options cannot expand the adapter's single-choice contract: `n` may be omitted, `1`, or `null` (the API default of one); other values are rejected.
Responses/Chat/Azure sampling fields cannot replace the frozen model, history, tools, output capacity,
stream controls, `store`, `include`, `previous_response_id` or `conversation`. These conflicts fail
at binding, before credentials or a potentially billable request are dispatched.

Responses retains terminal usage before reporting `response.failed` or processing an incomplete
response. At the length limit, complete calls stay executable and unfinished calls get failure receipts.
Known incomplete text/refusal endings can complete as length or content-filter results. Received raw
usage stays with the original request.
All three Responses families retain an explicit `input_tokens_details.cache_write_tokens` count,
including zero, from completed, incomplete and failed terminal responses. Missing or invalid counts
remain unknown on older and compatible endpoints. The complete raw receipt preserves cache-lifetime
details; the usage ledger applies the request's configured cache-write price rather than inferring a
price from those details.

Azure requires the complete endpoint, deployment and API version selected by the Host. It validates
or appends the API-version query and uses deployment as the request model. Resource defaults and
maps are Host configuration, not hostname guesses. Auth resolver extensibility alone is not evidence
that every Entra login/refresh path is integrated.

### Anthropic and GenerateContent

Anthropic preserves block/signature identity. Its subscription OAuth mode is an explicit frozen model
configuration, including the required identity system block, headers and tool-name mapping; API-key
and workload-federation requests do not accidentally inherit that body contract. `pause_turn` currently
fails as unsupported because resumable server work needs an orchestration contract, not a fabricated
completed Run. Received provider server tools are not automatically declared executable client tools.

Google and Vertex use complete `:streamGenerateContent` endpoints with `alt=sse`. EOF is accepted
only after a real finish reason; empty and `FINISH_REASON_UNSPECIFIED` values are nonterminal.
Trailing usage is retained. Original thought signatures are model-scoped.
Changing models keeps portable content and drops incompatible originals. A partial function argument
stream uses the per-call refusal path. Gemini API keys, Vertex express API keys and Host-owned ADC
are different authentication/routing paths; see [AUTH.md](AUTH.md).

### Mistral and Pi messages

`mistral-conversations` names the locked SDK's chat-completions family, not Mistral's separate stateful
Conversations API. The profile has consistent nine-character alphanumeric tool IDs, typed text/thinking
arrays, joined thinking chunks, object-form tool arguments and `model_length` handling. DONE or clean
EOF needs a prior finish reason. Thinking chunks emit public reasoning progress while their wire originals
remain intact. Host `compat.thinkingFormat:"mistral-prompt"` selects an explicit on/off switch:
`on` supplies `protocol.promptMode:"reasoning"`, and `off` omits it. Prompt mode cannot coexist with
reasoning effort; other Mistral models keep their configured effort mapping. `compat.promptCacheKey`
becomes `protocol.promptCacheKey`, the body cache key and request-local `x-affinity`.
These semantics must not weaken the OpenAI Chat adapter's terminal contract.

`pi-messages` preserves that HTTP wire format's signed blocks, tool pairing and native usage. Tool-start
progress precedes arguments; reopened block indices and duplicate call IDs are rejected. Missing
terminal usage stays missing, and raw receipts retain response model metadata. Using
this adapter does not invoke Pi's agent execution loop or migrate Pi histories into Catalog.

### Codex SSE

Codex requires its authorized `/codex/responses` endpoint, top-level system instructions, encrypted
reasoning inclusion, `store:false`, session/request identity and a frozen branch/Run-derived cache key.
The credential binding must supply both Bearer authorization and the account header; the adapter does
not decode JWTs to invent account authority. It uses honest Varin originator/user-agent metadata.

The locked contract does not accept output-capacity/sampling parameters on this path; those options
fail rather than pretending to enforce a wire budget. WebSocket incremental state, account-keyed socket
pooling and zstd are not implemented by the SSE adapter. Live account authorization requires separate acceptance.

### Bedrock

ConverseStream uses `/model/{encodedModelId}/converse-stream` and AWS binary eventstream, not SSE.
The decoder validates prelude/message CRC32, fragmented frames, content type and event budgets. Success
requires `messageStop` plus a complete final frame. An unclosed tool block gets a per-call rejection
and the decoder continues through trailing usage and framing. Framing and order errors still fail.
Exceptions are sanitized
and never trigger retries. Signed reasoning/redacted bytes remain model/connection-scoped originals.

The Host resolves bearer keys or its existing AWS credential-chain/SigV4 owner. Model ARN region takes
precedence for standard endpoints; explicitly registered custom endpoints remain intact. Private auth
messages carry method, endpoint and the SHA-256 digest of exact frozen HTTP bytes, not prompt bodies.
Configured options are implemented by the actual serializer; full SDK option/live-cloud parity is
not implied by this transport.

## Verification

[tests.rs](tests.rs) and module-local tests cover serializers, framing, opaque replay, usage,
cancellation and loopback requests. Host auth/configuration tests cover the production selection and
private bridge separately. Live provider accounts, network/proxy environments and platform credential
chains require appropriate acceptance. See [development](../../../../../docs/development.md) for
verification entry points; historical pass counts belong in Git, not this contract.
