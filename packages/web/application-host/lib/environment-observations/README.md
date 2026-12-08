# Environment observations

Documents edits, Git status changes and completed user terminal commands can be included as
observations in a native conversation. [runtime.ts](runtime.ts) associates observations with the
Source and conversation, while Rust Catalog and ContentStore retain accepted content. Agent tool
results keep their existing history owner. KnowledgeStore owns Bot knowledge and plans.

[coordinator.ts](coordinator.ts) schedules capture by source. If an observation is lost or cannot be
captured, its diagnostics report a gap. A crash between a Documents commit and capture can lose that
observation. Observations provide context for a later request and do not start a paid turn on their own.

The model receives a short representation of captured content. `read_thread` can retrieve the original
under the conversation's access scope. Terminal shell integration reports discarded oversized frames in
session diagnostics. See [runtime context](../../../../../docs/runtime.md#context-preparation--compaction).
