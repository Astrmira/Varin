# Memory ownership and Agent personalization

Varin separates **ordinary Agent memory** (explicit, lightweight notes and prompt overrides stored in a Rust typed record) from **Bot long-term memory** (KnowledgeStore-backed narratives, recall, and background organization). Native instruction/skill resources have a separate owner in [agent-resources/DOCUMENTATION.md](../agent-resources/DOCUMENTATION.md).

## Entrypoints and routes

| File(s) | Responsibility |
| --- | --- |
| [`agent-personalization.ts`](agent-personalization.ts), [`agent-personalization-routes.ts`](agent-personalization-routes.ts), [`personalization-context.ts`](personalization-context.ts), [`prompt-tool-catalog.ts`](prompt-tool-catalog.ts) | Rust `agent.personalization` record owner, `/api/agent-personalization` CRUD routes, prompt projection, and settings tool catalog |
| [`memory-service.ts`](memory-service.ts), [`bot-recall.ts`](bot-recall.ts), [`memory-sources.ts`](memory-sources.ts), [`bot-recall-context.ts`](bot-recall-context.ts) | Bot/user/Thread KnowledgeStore memory CRUD, provenance validation, and recall ranking/context |
| [`bot-history.ts`](bot-history.ts), [`memory-inference.ts`](memory-inference.ts), [`memory-organization-runtime.ts`](memory-organization-runtime.ts) | Native Bot history/span reading, Catalog `MemoryWork` inference, and background organization |
| [`organize-paragraph.ts`](organize-paragraph.ts), [`forget-memory.ts`](forget-memory.ts) | Relationship classification, verified organization and original message selection for forgetting |
| [`thread-memory.ts`](thread-memory.ts), [`thread-memory-routes.ts`](thread-memory-routes.ts) | Explicit chat-selection preview, save, and undo |
| [`thread-remember.ts`](thread-remember.ts), [`thread-remember-routes.ts`](thread-remember-routes.ts) | Composer quick-save routing to Bot/user memory or ordinary Agent notes |

Kernel tool bridges live in [`../kernel/memory-owner.ts`](../kernel/memory-owner.ts), [`../kernel/bot-memory-owner.ts`](../kernel/bot-memory-owner.ts), and [`../kernel/thread-context.ts`](../kernel/thread-context.ts).

## Ordinary Agent personalization and Thread context

- **Storage & CAS**: `agent-personalization.ts` owns one Rust typed record (`agent.personalization`) holding global, project (by configured project ID), and Thread (by native Thread ID) notes plus scoped system-prompt edits. No background extraction or implicit import occurs for ordinary chats. New notes append via the serialized writer without a preliminary read; updates/deletes require the observed revision and reuse atomic `storage.record.put` receipts (`runtime.memory.reconcile` settles lost returns without replaying writes).
- **Kernel client lifecycle**: Personalization lives on the Host; its scoped kernel client binds to one kernel epoch and reacquires a fresh grant after kernel exit. Stale internal grants fail as execution-preparation errors, never source-auth loss.
- **Scope isolation**: `kernel/memory-owner.ts` and `kernel/thread-context.ts` enforce admitted Run, operation, and scopes (children do not inherit parent Thread notes or assembled system prompts; Bot contexts exclude ordinary notes/prompt profiles and fail closed on Thread-note writes).
- **Context checkpoints & delivery**:
  - Immutable context checkpoints separate the frozen memory snapshot from editable prompt sections. Note edits are immediately readable via `memory` tools without mutating an already prepared `RequestSnapshot`.
  - `ContextPreparation` runs outside Catalog locks before freezing a new request; pre-admission failures emit a durable `context.preparation_failed` fact without fabricating a ModelStep.
  - Catalog stores a read-only scoped projection of newer note facts (`EnvironmentFact` provenance) until a compaction snapshot covers them. Native tool receipts suppress duplicate delivery only when matching the confirmed Operation, origin, and receipt body. Failed/cancelled requests never mark facts committed; forks copy known-note identities without copying another branch's delivery ACKs.
  - Compaction atomically publishes summary, memory snapshot, and effective system text under profile CAS while preserving newer notes and tail history.
- **Schema & retention**: Read-only SQLite checks validate canonical TEXT primary keys, non-partial BINARY/ASC revision indexes, and FK actions before writable open (malformed stores are preserved, never migrated/reconstructed). Per-note tombstones and typed-record receipts remain retained while old checkpoints or unresolved effects may reference them.

## Bot memory

KnowledgeStore owns the accepted understandings for a Bot, a shared user, or an isolated conversation. An understanding records applicability, provenance, origin, and revision times. Original events remain in the Catalog. Program-generated paragraph pointers delimit the original message range, and supersedes links preserve earlier evidence across revisions. The KnowledgeStore logical-format migration keeps the earlier cursors and authoritative exclusion records. Verify upgrades on a cold copy before starting a Host against the original data directory.

### Organization and review

The Host schedules organization at a published compaction, when a user starts work in another Bot conversation, after a day of inactivity, and before sleep. It reads the original conversation through the published boundary and combines relevant candidates with the versions delivered during those turns. A bounded daily review checks older understandings using newer evidence. Prepared jobs and cursors resume after reopening the Host.

Organization classifies every candidate against the original conversation and generates text for the changed candidates and new understandings. With a decision binding, separate checks verify the proposed work and the authority for a change to a user-edited row. Without a decision binding, generation supplies the full relationship table and revised texts in one response. The organizer freezes each stage in Catalog MemoryWork. The KnowledgeStore commits rows, changes, report, cursor and mutation receipt together. Bot, user and session stores commit independently under their original writers, and a retry settles the receipts for completed stores before processing the remaining destinations.

### Selection and delivery

Bot recall selects from distinct views of the current input, active goal and related matters. Text, content vectors, applicability vectors, related work and recently changed understandings contribute ranked candidates. A decision binding judges previously unseen candidates and operates within a measured time budget. A late answer can contribute to the following round. Without a decision binding or on timeout, the fused ordering provides initial results. The UI reports binding state, recall latency and timeout counts.

Native input identity fences selection to a Run, a newly admitted input, or a context publication. New understandings are appended as context facts, with revisions and invalidations sent separately. A summary holds its immutable memory baseline. The read-only Bot memory tool searches current understandings and returns their versions and paragraph pointers for original history reads.

### Isolation and forgetting

Each Bot conversation has independent recall and write switches, initially enabled. Turning off shared recall limits view and tool reads to its own memory and clears earlier shared content from subsequent context. Reopening shared recall resumes automatic selection at the next input. Turning off shared writes directs new understanding to the conversation store. Reopening shared writes starts at the current history boundary so an older paragraph or a new fork cannot republish private history. With recall off and writes on, the conversation store retains its own copy while shared memory learns separately. The same rules apply to each participating Bot's private group conversation.

Forgetting previews the original messages that express the understanding and lets the user adjust the set. The store archives the understanding and excludes the selected whole HistoryItems along their source and affected context projections. The Catalog rebuilds summaries that had absorbed that material. Older exclusion ranges continue to filter their original content. Visible original chat history remains accessible to the user.

## Composer quick save

[`thread-remember.ts`](thread-remember.ts) resolves destinations from the bound Catalog Thread/branch (Bot/shared-user memory for Bots; Thread/project/global notes for ordinary conversations). Saves keep explicit user-edited text with observed revision and stable mutation ID so lost responses replay the original receipt safely. Optional model-assisted drafting runs as a separately confirmed normal task whose output requires user review before saving.

## Verification

`agent-personalization.native.test.ts` and native memory delivery suites cover Rust persistence, scope isolation, CAS conflicts, and checkpoint publication. See [development guide](../../../../../docs/development.md).
