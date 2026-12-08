# Knowledge storage

This module owns **plans**, **symbol indexes**, and **Bot/user long-term knowledge** backed by TriviumDB 0.9.3. Ordinary Agent notes and editable system instructions live in the Rust typed-record owner described in [memory/DOCUMENTATION.md](../memory/DOCUMENTATION.md); new environment observations live in the native Catalog/ContentStore via [`environment-observations`](../environment-observations/README.md). See [retrieval.md](../../../../../docs/retrieval.md) for cross-domain retrieval behavior.

## Entrypoints and process architecture

| File(s) | Responsibility |
| --- | --- |
| [`store.ts`](store.ts), [`store-contract.ts`](store-contract.ts), [`store-protocol.ts`](store-protocol.ts) | Async Host facade, DTOs/errors (no native addon load), and typed IPC protocol |
| [`store-process.ts`](store-process.ts), [`store-worker.ts`](store-worker.ts), [`store-engine.ts`](store-engine.ts) | Private Node storage child-process launcher, worker entry, and native engine |
| [`database.ts`](database.ts), [`persistence.ts`](persistence.ts) | Shared native open, format migration, and WAL/checkpoint scheduler |
| [`plan-store.ts`](plan-store.ts) | Native Thread/branch plan versions, fork captures, and atomic mutation receipts |
| [`symbols.ts`](symbols.ts), [`association-refresh.ts`](association-refresh.ts), [`file-purge.ts`](file-purge.ts), [`file-purge-engine.ts`](file-purge-engine.ts), [`import-resolve.ts`](import-resolve.ts), [`index-scope.ts`](index-scope.ts) | Workspace symbol graph, cooperative association refresh, and stepped catalog purge |
| [`context-runtime.ts`](context-runtime.ts), [`recall-material.ts`](recall-material.ts) | Context and recall material helpers |
| [`semantic/DOCUMENTATION.md`](semantic/DOCUMENTATION.md), [`vectors/DOCUMENTATION.md`](vectors/DOCUMENTATION.md) | Derived semantic vector storage, inference adapters, and Bot knowledge vector index |

- **Two private storage workers per Host generation** (`store-process.ts`): one for authoritative workspace/user `.tdb` stores (plans, Bot/user knowledge, symbol graph) and one for derived semantic vector stores so vector builds cannot block plan/memory IPC. Electron runs its own executable in Node mode; production builds emit `store-worker.js` next to the facade (`app.asar.unpacked` on desktop).
- **IPC & teardown invariants**: Exhaustive method allowlist; one transport batch in flight per owner (64-request scheduling batch, not a rejection limit); contiguous store groups flush before returning. Closing rejects new calls, drains admitted work, and awaits child exit (releasing Windows mmap handles). Process loss rejects pending calls as unknown outcome (never auto-replays writes or falls back in-process). Shutdown collects errors across workers so a semantic close failure never skips durable authority close. Native `TDB_CORRUPTED_FILE` codes survive IPC; corrupt stores are never deleted or auto-recreated.

## Storage engine, upgrades and checkpoints

KnowledgeStore owns Bot and user understandings, plans and the workspace symbol graph. A separate
worker owns derived semantic indexes. Stores open on demand, retain their identity across calls and
checkpoint changes. [Backup and upgrade](../../../../../docs/ops/cold-backup.md) describes operational
requirements. The current implementation is in [database.ts](database.ts) and [persistence.ts](persistence.ts).

## Bot memory storage boundary

- [Host knowledge stores](host-stores.ts) own each lazy open, including the shared user store. They coalesce concurrent opens, drain in-flight opens at shutdown, and close a retiring scope before Bot file cleanup. Bot and Thread scope IDs map to filename-safe keys through [`owner-scope.ts`](owner-scope.ts). Vector reconciliation receives the original scope ID.
- Bot memories carry paragraph pointers and same-store predecessors for provenance. Archiving uses `invalidAt`; forgotten version chains are deleted and no longer eligible for retrieval.
- Each branch has one organizer cursor in the Bot store. Destination stores commit local edits with an idempotent receipt. The Bot store advances the cursor and clears covered recall logs after all stores are committed. A rolling per-branch buffer limits unprocessed recall accounting without changing original history. The Catalog owns conversation memory settings, scheduling and frozen inference. See [Bot memory organization](../memory/DOCUMENTATION.md#organization).

## Native Thread plans (`plan-store.ts`)

Native Agent and Bot plans are scoped to their Thread and branch in the shared user store. Updates
create versions, and branches capture their visible plan. Deleting a Bot removes its dedicated
knowledge store and makes its plan records inaccessible through public APIs.

## Bot understanding format

An understanding records its origin, source paragraph and revisions. Derived content and applicability
vectors can be rebuilt from the accepted records. [Memory](../memory/DOCUMENTATION.md) describes
organization, review and forgetting.
