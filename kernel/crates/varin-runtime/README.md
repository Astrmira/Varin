# Agent runtime crate

`varin-runtime` owns native conversation history and execution in the Catalog. ContentStore holds
immutable message bodies and media. [Runtime](../../../docs/runtime.md) · [Kernel](../../README.md)

## Code map

| Responsibility | Entry points |
| --- | --- |
| Catalog and upgrades | [catalog.rs](src/catalog.rs), [catalog_upgrade.rs](src/catalog_upgrade.rs) |
| Conversation history, metadata and navigation | [catalog_threads.rs](src/catalog_threads.rs), [catalog_execution.rs](src/catalog_execution.rs), [catalog_navigation.rs](src/catalog_navigation.rs) |
| Execution and scheduling | [execution.rs](src/execution.rs), [supervisor.rs](src/supervisor.rs), [resource_admission.rs](src/resource_admission.rs) |
| Content, media and attachments | [content.rs](src/content.rs), [output.rs](src/output.rs), [catalog_attachments.rs](src/catalog_attachments.rs) |
| Model providers and context | [providers](src/providers/README.md), [context_job.rs](src/context_job.rs), [composition.rs](src/composition.rs) |
| Collaboration and child work | [catalog_collaboration.rs](src/catalog_collaboration.rs), [catalog_delegated.rs](src/catalog_delegated.rs), [catalog_messages.rs](src/catalog_messages.rs) |
| Follow-ups and schedules | [catalog_followups.rs](src/catalog_followups.rs), [catalog_followup_events.rs](src/catalog_followup_events.rs), [catalog_calendar.rs](src/catalog_calendar.rs) |
| Goals, Bot state and memory work | [catalog_goals.rs](src/catalog_goals.rs), [catalog_bot.rs](src/catalog_bot.rs), [catalog_memory_work.rs](src/catalog_memory_work.rs) |
| Usage and harness bindings | [catalog_usage.rs](src/catalog_usage.rs), [catalog_harness_threads.rs](src/catalog_harness_threads.rs) |

## Boundaries to preserve

Catalog owns native conversation state; its writer commits metadata and references to ContentStore.
[AGENTS.md](../../../AGENTS.md#boundaries-that-matter) describes shared security and data boundaries.

## File handoff

`dispatch` and `send` accept a retained attachment reference or a path in the sender's Source. The file
owner captures the selected version for recipients. Attachments remain available in history, queued
inputs and reports. [Attachments](../../../docs/resources.md#immutable-attachments)

## Request and context cost model

Requests use the admitted history, context and tools. Compaction creates a summary while preserving
selected original messages and media; the original history remains available. [Context preparation](../../../docs/runtime.md#context-preparation--compaction)

## Composition with the kernel and Host

[Run assembly](../varin-kernel/src/run_assembly.rs) connects the runtime to kernel resources and Host
services. The Host provides credentials, extension and MCP bindings. [Host adapters](../../../packages/web/application-host/lib/kernel/DOCUMENTATION.md) ·
[MCP](../../../packages/web/application-host/lib/kernel/MCP.md)

## Quoted user input

[input_quotes.rs](src/input_quotes.rs) handles structured quote objects and text ranges in user input.
The model sees selected text with its source context; images and files use their retained media owners.
