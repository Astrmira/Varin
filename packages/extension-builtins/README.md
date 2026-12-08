# Varin built-in extensions

This package ships the manifests and runtime assets for Varin's built-in capabilities. The extension
Host and the relevant domain owners provide their activation, permissions and execution. [Extensions](../../docs/extensions.md)

- `varin.builtin.web` supplies web search, fetch, document and material tools.
- `varin.builtin.research-discovery` supplies scholarly search and paper metadata.
- `varin.builtin.computer` supplies Computer Use tools through the Computer owner.
- `varin.builtin.browser` supplies browser discovery, observations, actions and file transfer.
- `varin.builtin.office` supplies Office reading, writing, rendering and export.

The runtime exposes tools according to work focus, permissions and configured capabilities.
`tool_describe` provides details and `tool_invoke` invokes deferred tools. [Tool disclosure](../../docs/runtime.md#tools-disclosure-capacity--execution-receipts)

`VARIN_BUNDLED_LANGUAGE_SERVERS` lists the shipped language providers. Their actual status belongs to
the Host language service. Assets include Pyright, HTML/CSS/JSON servers, YAML and Bash language
servers. [Language services](../web/application-host/lib/lsp/DOCUMENTATION.md)
