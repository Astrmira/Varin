# UI Stores

Zustand stores hold shared navigation, UI preferences and feature caches. The active Host remains
the authority for conversation, project, Git and execution data. Unsaved document text belongs to
the [Document Registry](../lib/documents/DOCUMENTATION.md).

## Architecture

### Feature cache / query stores

`useGitStore`, `useGitRepositorySelectionStore`, `useGitHubPrStatusStore` and `useFileSearchStore`
provide scoped views of Host data. The active Host session owns the associated caches and reads.

### UI state stores

`useUIStore`, `useDirectoryStore`, `useFeatureFlagsStore` and `useUpdateStore` hold navigation,
layout and presentation state. `useWorkOverviewStore` keeps disclosure preferences by conversation.
`usePreferencesStore` holds speech preferences.

### Thread / project coordination stores

`useProjectsStore` projects project metadata. `useThreadStore` tracks the selected conversation and
Catalog summaries. `useThreadDraftStore` holds composer drafts and pending inputs in memory.
`useMultiRunStore` tracks multi-model launches. `useConversationOrganizationStore` projects the
active Host's conversation organization. Switching Host retires the previous Host's pending views.
[Composer](../components/chat/composer/DOCUMENTATION.md) describes draft and submission behavior.

### `useTerminalStore.ts`

The terminal store owns tab arrangement and scrollback per directory. Tabs persist their arrangement;
live output is held separately so new output updates the relevant terminal view.

## Git / PR Stores

### `useGitStore.ts`

Git status, branches, history, diffs and loading state are cached by directory in the active Host
session. Git actions refresh the affected views.

### `useGitRepositorySelectionStore.ts`

The IDE's selected repository is a workspace view preference. It does not change the workspace or
a conversation's execution Source. Git diff paths resolve relative to the selected repository.

### `useGitHubPrStatusStore.ts`

The active Host session owns PR status and context for visible Git views. Views retain their own loading
and error state. Switching Hosts releases the prior session's caches and observations.

## Refresh Model

Git and PR views request and observe data while visible. Conversation observations update the relevant
Catalog projection. A failed read leaves the last known view available with its error state.
