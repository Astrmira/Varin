# Affected-file recovery journal

Recovery records affected files and supports restoring or undoing their changes. Rust Storage owns
the journal and retained file states; the Host coordinates editor buffers and conversation navigation.
The [recovery guide](../../../../../docs/ops/recovery.md) describes the user workflow.

## Ordinary workspace edits

Documents refactors and ordinary workspace edits use the same file journal. The Recovery panel shows
unresolved changes and retains affected editor drafts for review.

## Normal turn path

Controlled file writes retain the first state before a turn and the latest state after it. Read-only
turns do not create an empty file checkpoint. Recovery records the affected paths rather than scanning
the entire workspace. Explicit encoding changes are retained with the file states, including when the
bytes do not change.

## Restore path

The user can inspect changed files, name a point, restore selected paths and undo a restore. A file-only
restore leaves the conversation active. Combined recovery restores affected files and moves the
conversation to the selected history point. A changed file or unsaved editor buffer is presented for
review; clean files can proceed. The current state is retained for undo.

For a conversation spanning multiple Hosts, each original file owner restores its own files. The
conversation Host coordinates the participants and navigates the branch after the file phase. This
coordination is not a cross-Host atomic filesystem transaction.

## Coverage boundary

Varin's controlled writes, edits, integration and workspace-edit operations provide before and after
states. Generic processes can change files without a portable pre-write hook, so those changes can make
a turn's file coverage incomplete. Conversation-only recovery remains available.

## Persistence

The built-in recovery provider shares Rust Storage with WorkingState, under the Application Host's
kernel data directory. Replacement providers may offer their own storage locations and management
controls. Shared file content remains available while other work, revisions or recovery points retain it.

Storage settings show managed application data and support a preview before cleanup. The preview is
scoped to the authenticated Host and selected storage target; it does not remove project files or
release recovery points. Managed connections can expose the same controls for their own storage when
the target supports them. See [Storage](../../../../../docs/resources.md#immutable-workingstate--native-workspaces).
