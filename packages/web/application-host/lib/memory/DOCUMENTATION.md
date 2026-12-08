# Memory ownership and Agent personalization

Varin separates **ordinary Agent memory** (explicit, lightweight notes and prompt overrides stored in a Rust typed record) from **Bot long-term memory** (KnowledgeStore-backed narratives, recall, and background organization). Native instruction/skill resources have a separate owner in [agent-resources/DOCUMENTATION.md](../agent-resources/DOCUMENTATION.md).

## Entrypoints and routes

| File(s) | Responsibility |
| --- | --- |
| [`agent-personalization.ts`](agent-personalization.ts), [`agent-personalization-routes.ts`](agent-personalization-routes.ts), [`personalization-context.ts`](personalization-context.ts), [`prompt-tool-catalog.ts`](prompt-tool-catalog.ts) | Rust `agent.personalization` record owner, `/api/agent-personalization` CRUD routes, prompt projection, and settings tool catalog |
| [`memory-service.ts`](memory-service.ts), [`bot-recall.ts`](bot-recall.ts), [`memory-sources.ts`](memory-sources.ts), [`bot-recall-context.ts`](bot-recall-context.ts) | Bot/user/Thread KnowledgeStore memory CRUD, provenance validation, and recall ranking/context |
| [`bot-history.ts`](bot-history.ts), [`memory-inference.ts`](memory-inference.ts), [`memory-organization-runtime.ts`](memory-organization-runtime.ts) | Native Bot history/span reading, Catalog `MemoryWork` inference, and background organization |
| [`organize-paragraph.ts`](organize-paragraph.ts) | Relationship classification, generation and verification |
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

KnowledgeStore owns the accepted understandings for a Bot, a shared user, or an isolated conversation. An understanding records applicability, provenance, origin, and revision times. Original events remain in the Catalog. Program-generated paragraph pointers delimit the original message range, and supersedes links preserve earlier evidence across revisions.

### Organization

Compaction can start memory organization. The Bot store tracks progress per branch. The organizer
reads relevant conversation passages and existing understandings, then proposes updates. User-authored
memory receives additional review; conflicts can be resolved in the memory page. A sleeping Bot does
not start organization, and unfinished work can continue after restart.

### Selection and delivery

Recall selects relevant understandings using the current input, goal and related work. The memory
tool searches and reads those understandings and can remember, revise, archive or forget at the
user's request. Actions select a Bot or user scope; conversation memory settings govern whether
writes reach shared memory or an isolated conversation copy.

### Isolation and forgetting

Each Bot conversation has independent recall and write switches, initially enabled and persisted atomically with conversation creation in Catalog metadata. Turning off shared recall limits view and tool reads to its own memory and clears earlier shared content from subsequent context. Reopening shared recall resumes automatic selection at the next input. Turning off shared writes directs new understanding to the conversation store. Each write policy takes effect past the recorded original history boundary. A fork reuses boundaries on its inherited history. Pending user conflicts link to their paragraph and can be accepted, kept, or edited from the memory page. With recall off and writes on, the conversation store retains its own copy while shared memory learns separately. The same rules apply to each participating Bot's private group conversation.

Forgetting deletes an understanding and its version chain from KnowledgeStore. Vector invalidation removes the content and applicability documents for the deleted IDs. Delivered memory is withdrawn through invalidation. Original conversation history remains readable. For each branch of the affected owner whose cursor differs from its head, the Bot store retains a temporary reminder through the branch head at deletion. The generator receives it only for those passages. Advancing the cursor through that head removes the reminder.

The archive view shows current archived tips. Restoring a tip clears its archive flag in place, records user origin and restores recall eligibility. Restoring a historical version creates a new version, and consecutive copies of the same text collapse in the history view.

## Composer quick save

[`thread-remember.ts`](thread-remember.ts) resolves destinations from the bound Catalog Thread/branch (Bot/shared-user memory for Bots; Thread/project/global notes for ordinary conversations). Saves keep explicit user-edited text with observed revision and stable mutation ID so lost responses replay the original receipt safely. Optional model-assisted drafting runs as a separately confirmed normal task whose output requires user review before saving.
