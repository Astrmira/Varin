# Model connections, settings and credentials

`ModelsService` owns model connections, saved model selections and purpose settings on the Application
Host. Rust owns provider execution and usage records. [Providers](../../../../../kernel/crates/varin-runtime/src/providers/README.md)

## Entrypoints and storage

| Responsibility | Entry |
| --- | --- |
| Connections, models and discovery | [service.ts](service.ts), [discovery.ts](discovery.ts), [directory.ts](directory.ts) |
| Settings and project trust | [settings.ts](settings.ts), [project-trust.ts](project-trust.ts) |
| Credentials and authentication | [credentials.ts](credentials.ts), [oauth.ts](oauth.ts), [google-auth.ts](google-auth.ts), [aws-auth.ts](aws-auth.ts) |
| Tokenizers | [tokenizers.ts](tokenizers.ts), [token-count.ts](token-count.ts) |
| Purpose and delegation models | [delegation-catalog.ts](delegation-catalog.ts), [classifier.ts](classifier.ts), [rerank.ts](rerank.ts) |
| Extension contributions | [extensions.ts](extensions.ts) |
| Model test and usage | [test-route.ts](test-route.ts), [usage-routes.ts](usage-routes.ts), [pricing.ts](pricing.ts) |

`models.json` stores connections, `agent-settings.json` stores Agent and purpose settings, and
`model-auth.json` stores model credentials. Trusted projects can supply their own settings. The model
directory and tokenizer files are caches. [Client API](../../../../application-client/src/model-connections.ts)

## Channels, metadata and connection options

A channel represents a connection and its saved models. A model may use a distinct upstream request
ID and declare its capabilities, thinking levels and protocol. Directory metadata and discovery help
populate model settings; user overrides remain authoritative. Testing a connection or model uses the
saved or selected connection and reports its result in Settings.

Connections can specify supported headers, endpoint paths and proxy behavior. Host-wide retry settings
are evaluated by the native runtime. [Connection options](connection.ts) · [Retry policy](retry.ts)

## Tokenizer metadata and cache

Models can specify tokenizer encodings, public tokenizer files or an explicit local file. The Host
prepares and caches them for context estimates. When a tokenizer is unavailable, the runtime uses a
reference estimate. [Tokenizer configuration](tokenizer-metadata.ts)

## Delegation model selection

The optional delegation selector chooses a configured chat or decision model for unspecified child
settings. It uses available model descriptions and capabilities; the selected binding applies to the
child. [Delegation catalog](delegation-catalog.ts)

## Authentication and retained bindings

Connections can use saved credentials, environment values, OAuth/device flows or supported cloud
credential chains. The Host owns credentials and supplies them to the selected provider at dispatch.
Replacing a saved key is explicit. A connection draft cannot overwrite a newer connection when
the model list refreshes. On HTTP 401 the failure card opens the affected connection in Settings.
Project trust controls access to project configuration. [Provider authentication](../../../../../kernel/crates/varin-runtime/src/providers/AUTH.md)

## Extension protocol and authentication contributions

`varin.models@1` extensions can contribute channel metadata, authentication and protocol adapters.
Reviewed providers use the runtime's model execution owner. [Extension SDK](../../../../extension-sdk/README.md)

## Purpose inference and usage accounting

Conversation, embedding, rerank, decision and image purposes use their configured models. The native
usage ledger records per-request usage and pricing; external Agents report their own usage separately.
[Usage](../../../../../docs/runtime.md#providers-usage-ledger--image-tools)
