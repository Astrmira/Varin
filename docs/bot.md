# Long-Lived Assistant (Varin Bot)

A **Bot** is a persistent assistant that coordinates work across conversations and devices. Execution still belongs to the native Rust Agent runtime, external harnesses, and existing resource owners — there is no separate Bot executor.

The Bot talks through the work with the user, decides what to handle directly and follows up on delegated tasks. Work done in the Bot conversation uses that conversation’s time and context. A delegated Agent has its own conversation that the user can open and participate in. Its report continues the Bot conversation, so the Bot can answer the user and end its turn after dispatching. The Bot prompt guides it to hand off exploration, long runs and broad edits, and to handle short work that belongs in the conversation. The Bot's identity takes the place of the default assistant preamble. A selected system file still comes first. [Prompt](../packages/web/application-host/lib/kernel/thread-context.ts)

In both direct sessions and group conversations, the Bot has task dispatch, messaging, conversation lookup and organization at hand, alongside memory, schedules, file reads and edits, and interactive replies. It can discover and invoke other admitted tools, including the terminal, browser and desktop, as needed. Its dispatch roster lists native work focuses, custom Agents and configured external harnesses. [Runtime tool disclosure](runtime.md) · [Collaboration](collaboration.md)

An Agent the Bot dispatches is an ordinary main Agent: it gets the ordinary system prompt, personalization profiles, Agent memory notes and main-task guidance, plus one sentence naming the Bot that started the work. The Bot's own instructions and memory stay with the Bot's conversations. Execution ownership still follows the dispatch ancestry, so sleep, activity, inactivity watching, report delivery and wake-ups count the work under the Bot. Children dispatched before this keep their frozen Bot worker context and memory tool. [Context](../packages/web/application-host/lib/kernel/thread-context.ts) · [Child tools](../kernel/crates/varin-kernel/src/child_capabilities.rs)

New configs open in the `varin.bot` shell ("Varin") and auto-create a default general assistant when none exists; multiple Bots remain supported with separate identities, home dirs, memory, schedules, and appearances ([bot-appearances.md](bot-appearances.md)).

## Group chats

When a user message has one recipient, the composer can override that Bot’s thinking level for this message. The Host checks the choice against the recipient and model and retains it through queued delivery and retries. With multiple recipients, each Bot uses its own conversation or profile setting.

The Bot sidebar can open a shared timeline with several Bots. Explicit mentions and replies address the selected members. An ordinary user post reaches the members who have enabled listening in that group. Bots can read published posts and shared files on demand, change their own listening setting, and address another member through native collaboration. Group schedules run in the owning member's room conversation, under that member's existing Calendar scope.

The Host coordinates room membership and publication through a revisioned kernel storage record. Each participant has a private native Thread for group execution. File bytes use the existing blob and attachment owners. The group timeline publishes assistant replies and explicitly shared tasks, while approvals and questions refer to the original operation. [Host service](../packages/web/application-host/lib/bots/bot-group-chat.ts)

Published replies and live text in the group timeline render disclosures, tabs and links to native objects. The group uses the publishing conversation and run to resolve these links. Choices, fields, forms and embedded works appear as readable text. [Interactive content](interactive-content.md)

## Profile, Model Resolution & Sessions

- **Settings**: The Bot directory uses the same groups and order as the conversation sidebar. Each Bot has a Profile and Memory page. One save applies changed profile fields, including appearance. Bot work and its results are accessible from the conversation side panel under **All work**. Settings → Memory owns service-wide memory automation, and **Model roles** owns the memory organizer model.
- **Model and thinking.** Choosing either in a Bot conversation saves the pair to that Thread immediately, including an empty conversation. Its branches share the choice. Direct messages, queued turns and background wakes use it after reopening or restarting the Host.
- Conversations without a saved choice inherit the Bot profile, then the shared conversation default. Changes take effect at the next model-request boundary. An already dispatched request and its tool results finish with their original model.
- **Sessions & branches**: A Bot owns multiple independent native Threads (`thread:bot:<botId>:<uuid>`, created via `POST /api/harness/bots/:botId/sessions` while awake) sharing identity, profile, home dir, memory, and schedules. `POST /api/harness/bots/:botId/entry` resolves the actual active entry Thread atomically in Catalog.
- A new session takes the request's identity, including an explicit anonymous identity on a passwordless Host. Background work can use the persisted Host owner when it omits an identity. Existing private sessions remain accessible to their original owner through an authenticated connection.
- **Opening a Bot**: Its sidebar name opens the direct conversation with the latest visible activity. Messages, visible replies, failures, and requests for user input count. Rename, pin, read status, and work in a group or independent scheduled run leave the order alone. The separate list control expands its conversations in place. If the Bot is awake and has no eligible conversation, the sidebar opens a local draft.
- **Sidebar organization**: A Bot's row menu opens a local conversation draft or its conversation directory. The first send creates the conversation. The directory and sidebar read the Catalog's conversation visibility, including readable legacy public sessions. Bot folders live in Rust Storage (`bot.organization:sidebar`, CAS-checked, pushed via `varin:bot-organization-changed`), separate from shared conversation organization (`organization` tool / Catalog).
- **Direct follow-up default**: Bot direct sessions use `botFollowUpBehavior` (default `steer`), determined by `bot_id` + parent relation (shell-independent). `Alt+Enter` / button action queues after the current turn.

## Schedules, Event Watches & Follow-Ups

Aggregated under **Schedules & Watches** (`follow_up` tool: `sources`, `arrange`, `route`, `backlog`, plus existing read/control actions). Watches can be created even before a Bot session has its first Run.

- **Event watch**: Stores name, intent, plugin connection + account, exact-subset attribute filter (semantic judgment stays in intent for the model), target (native Thread/branch or external conversation), and delivery timing:
  - **Immediate**: Appends at next admissible boundary (wakes idle/fresh Bot session).
  - **Batch window**: Timer starts on first pending event (no infinite pushback).
  - **Scheduled**: Bound to a Bot Calendar definition on the same Thread/branch.
  - **Passive**: Queues until next normal turn (or manual "Process now", which still respects Bot sleep).
- **State snapshots & routing**: Plugins may mark events replaceable by state group (collapsing unread updates into latest body + state transition summary while keeping raw occurrences readable). Source objects can map explicitly to an existing native/external task, or opt into creating a new Bot session on first contact.
- **Trust boundary**: External events enter as environment input by default. Only an explicit authenticated user mapping for `(sourceObject, exactSender)` promotes messages to user-input semantics — plugin text/names never self-grant user identity.
- **Bot Calendar**: Assets live in the Bot's home dir under namespace `bot:<id>`, executed by the shared native Calendar (no Bot-specific timer).
- The Bot Schedules panel lists each definition once and groups its execution records underneath. **Schedules & Watches** and **New Schedule** open directly in the conversation area. An independent execution opens its own final reply from the original Run, with Markdown and output attachments. In the workbench, its conversation title includes the schedule name and the UTC time of the scheduled slot or manual trigger. A delivered continuation opens the original conversation at the calendar input and offers a return to that execution record. Independent Calendar work is outside the Bot's regular conversation list.
- File links in a saved reply, including a schedule result, open from that reply's original execution source. The Bot file panel uses the resolved workspace and file directly, so changing the current project does not change where a report opens.
- See [runtime.md](runtime.md#long-lived-event-watches) and [extensions.md](extensions.md).

## Task Inactivity Watchdog

- Running tasks with no new model request or tool dispatch for **20 min** (configurable/disableable in Chat settings) emit a deduplicated work event to the owning Bot session with actual status and idle duration.
- Scans conversational branch Runs only (excludes auxiliary runs like title/knowledge inference). Shared native clock wakes watchdogs, Waits, follow-ups, and schedules independently so one failure never stalls others.

## Reports, User Intervention & Silent Background Turns

- **Report routing**: Terminal child reports route back to the actual requester Thread/branch (first dispatch → dispatcher; re-delegation → `MessageRequest` requester). User-created threads that receive a work request also reply back on completion/failure/cancel without duplicating notifications if already followed. Active reports and `wait_child` share the same consumption identity.
- **Live intervention events**: User messages in child tasks, workbench file edits, finished user terminal commands, Git branch switches, history recovery, follow changes, or external reports append incremental events to the Bot's work queue (deduplicated per Bot in shared dirs; progress % stays UI-only).
- **Silent handling**: Background turns may update memory or delegate without producing a public reply; empty results create no chat bubble, unread badge, or completion toast. Real failures, questions, and permission prompts still surface.

## Sleep, Wake, Archive & Delete

- **Sleep** (`bot-lifecycle-runtime.ts`) is distinct from closing the UI or putting the desktop companion to sleep: it closes new admission first, then stops and drains native Runs, remote work, memory jobs, scripts, forwards, and Computer Use (`sleeping` / `asleep` / `sleep-failed` / `waking`). Unknown side effects remain visible and are never auto-replayed on wake.
- **Wake** reopens Bot admission when its resources are ready and releases each original Run that can safely continue. Runs with outstanding stop, request, or effect evidence stay held across later sleep cycles. The Bot panel can check for updated receipts without another sleep or wake.
- Only VMs verified as exclusive to that Bot shut down on sleep; shared or coordinator Hosts stay running.
- **Archive** sleeps the Bot to `asleep` first; unarchiving restores entry without waking.
- **Delete** drains the Bot's executors before removing its private data. Startup recovery and manual retries share the same deletion attempt while it is running. The Host publishes completion once the profile is gone so clients can refresh their Bot and conversation lists. Ended model requests can have unknown provider results or usage. Those results do not hold the Bot's data open, and any recorded usage stays in the usage ledger. Unreleased resources and unresolved tool effects still require reconciliation.
- Entrypoints: [bot-service.ts](../packages/web/application-host/lib/bots/bot-service.ts) · [bot-lifecycle-runtime.ts](../packages/web/application-host/lib/bots/bot-lifecycle-runtime.ts).

## Matters, Cross-Session Access & Projects

- **`matters`**: Free-form descriptions + Thread/branch links (CAS-updated). Holds understanding/association only — live Run/file/process state is always read from authoritative owners.
- **Cross-session visibility**: Bot direct sessions can discover and read all product conversations belonging to the same authenticated principal (`threads` / `read_thread`), and message them via `send` (subject to sleep/pause/model gates; never expands memory-write or child-cancel authority). Regular child agents do not inherit Bot-wide visibility.
- **Task reuse**: `send` (`afterCurrent: true` for sequential next work), `dispatch.background` (pinned `read_thread` head + item IDs; strips system prompts/thinking/file grants), or fresh `dispatch` (`inheritContext` for dispatcher context, `sourceAgent` for file source).
- **Projects**: `dispatch.projectId` freezes the project ID; actual Source, workspace MCP, skills, and instructions resolve on the target project's real Host/trust boundary (never copying the Bot's home dir grants or local `.varin/settings.json`).

## Continuous Context & Memory

- **Recall**: Driven by recent conversation, incoming reports/events, linked matters, and project metadata — as retrieval cues only (no file/thread grants). Stable recall IDs avoid reshuffling the memory prefix when unchanged.
- **Incremental organization**: Advances per-branch from the last processed position within model budget (skips model calls when nothing new arrived). User edits, active saves, and background organizer share KnowledgeStore CAS receipts (`MemoryWork` preserves frozen sources/results so lost responses resume commit without regenerating).
- A completed organizer response with invalid proposals or source quotes is rejected after its request is settled. The result remains inspectable, and the original source range becomes eligible for a fresh attempt under the existing retry policy.
- **Derived overviews & forgetting**: Overviews pin exact source memory revisions; edits/obsolescence drop stale overviews from default recall. **Forgetting** additionally excludes source spans from future requests/citations and rebuilds context checkpoints that absorbed them while leaving visible chat history intact.
- **Active maintenance**: Local background maintenance triggers on related writes; `memory.organize` / `rewrite` atomically merge, split, revise, or summarize memories in KnowledgeStore. Turning off embeddings falls back cleanly to text search.
- Details: [memory/DOCUMENTATION.md](../packages/web/application-host/lib/memory/DOCUMENTATION.md) · [knowledge/DOCUMENTATION.md](../packages/web/application-host/lib/knowledge/DOCUMENTATION.md).

## UI Projections & Companion

- Shell: `packages/ui/src/workbenches/bot/` (left: Bots → sessions → branches; center: chat; right: stage + Overview / Activity / Memory / Schedules / Profile). Side tabs handle work details, files, and computers while keeping chat mounted.
- **Activity**: `GET /api/harness/bots/:botId/activity` proxies Catalog `runtime.bot.activity.read` (cursor-paged, 30/page).
- **Presence**: `GET /api/harness/bots/:botId/presence` projects pending questions/permissions, running delegated work, and active replies, debounced ~250ms and pushed via `varin:bot-presence`.
- **Desktop Companion**: Reads the same Catalog attention snapshot; which Bot it accompanies is chosen in the companion menu independently of the active workbench shell.
