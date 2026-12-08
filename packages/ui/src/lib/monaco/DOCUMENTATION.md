# Monaco runtime foundation

The desktop/Web text editor loads Monaco on demand. The Document Registry owns text and revisions;
Monaco models and views project that state. [Editor workbench](../workbench/editors/DOCUMENTATION.md)

- [runtime.ts](runtime.ts) loads the editor and language definitions.
- [theme.ts](theme.ts) and [editor-options.ts](editor-options.ts) apply theme and user preferences.
- [model-registry.ts](model-registry.ts) and [diff-model-registry.ts](diff-model-registry.ts) own text and diff models.
- [language-bridge.ts](language-bridge.ts) connects diagnostics and language features to the Host language service.
- [editor-command-service.ts](editor-command-service.ts) exposes commands for the focused view.
- [run-debug-editor-adapter.ts](run-debug-editor-adapter.ts) presents debug and test state.
- [view-state.ts](view-state.ts) and [vim-adapter.ts](vim-adapter.ts) provide view and input behavior.

Agent context and patch review use the same editor and Document Registry. Accepted patches become
dirty buffers for review and save. [Agent/editor bridge](../agent-editor/DOCUMENTATION.md)
