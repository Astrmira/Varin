# Conversation Organization module

The Host adapter connects authenticated navigation requests to the Rust Catalog's conversation tree.
Catalog owns containers and conversation placement; Host Settings owns project registrations.
Bot sidebar groups have their own [Bot organization](../bots/DOCUMENTATION.md).
For new work created by a schedule, the directory includes its definition ID and name.
Running a schedule inside an existing conversation leaves its original grouping intact.

## Key files

- [service.ts](service.ts) provides read, creation, placement, project and metadata operations.
- [routes.ts](routes.ts) exposes the authenticated `/api/conversation-organization/*` routes.
- [labels.ts](labels.ts) resolves Bot and project names for presentation.

## Ownership and invariants

Each principal sees its accessible native and external conversations. Groups and projects organize
navigation; the selected execution Source belongs to the conversation's work. When project registration
and navigation cannot both complete, the response exposes the pending navigation state.
