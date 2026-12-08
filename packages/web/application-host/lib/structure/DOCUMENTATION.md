# Structure sources

The Host selects language and grammar recipes; Rust compute parses admitted files with Tree-sitter.
[Retrieval](../../../../../docs/retrieval.md) describes the Agent-facing use of these results.

## Ownership and source identity

Live and fixed Sources retain their own file revisions. Structure results identify the observed file
and report unavailable or incomplete parsing separately from an empty result.

## Consumers

`createStructureSource` provides outlines, imports, call shapes and classification when the selected
language supports them. `file_read` can select a symbol or enclosing code unit, with candidates for
ambiguous names. Plain file reading remains available when structured parsing is unavailable.
IDE language services have their own [language owner](../lsp/DOCUMENTATION.md).

## Grammar resources

Bundled grammars and queries live in `runtime/`; [languages.ts](languages.ts) and the build manifest
define the supported languages. Users can install additional grammar packs. Vue/Svelte expose complete
script, style and template elements; Markdown uses sections and XML uses elements.

To refresh the bundled Tree-sitter runtime after updating its package, run
`bun run --cwd packages/web structure:copy-runtime --refresh-parser-runtime`.
