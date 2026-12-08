# Document Registry

The Document Registry owns open text buffers, local revisions, dirty state, save and conflict handling.
[registry.ts](registry.ts) coordinates with the selected Host's Documents owner; [session.ts](session.ts)
binds a registry to its Host connection, and [hooks.ts](hooks.ts) provides UI subscriptions.

Workspace edits can combine text edits with file creation, rename and deletion. The Registry coordinates
open buffers with Host Documents and Recovery. Text changes remain unsaved until the user saves them.
Conflicts present the original, editor and disk versions. Agent patch review uses the same buffer owner.
[Editor workbench](../workbench/editors/DOCUMENTATION.md) owns tabs and layout.

## Encoding and format edits

The Registry retains Unicode text, encoding, BOM and line-ending intent. Users can reopen a file with a
chosen encoding or save it in another encoding. An unencodable edit stays in the draft and can be saved
as UTF-8. Format changes participate in undo and Recovery. Rust owns byte decoding and serialization.
[Documents](../../../../web/application-host/lib/documents/DOCUMENTATION.md)
