# Recovery and rollback

Varin offers conversation-only recovery, file recovery and combined recovery. File operations use the
original resource Host. [Recovery module](../../packages/web/application-host/lib/recovery/DOCUMENTATION.md)

## Choose the scope

- **Conversation only** restores the selected conversation point and editable input.
- **Conversation and files** previews and restores recorded file changes, then restores the conversation.
- **Files only** restores all or selected recorded paths from a round or named point while the conversation remains active.

In the Recovery panel, expand a round, select its start or end, and inspect or restore files. The menu
provides named points, restore history and storage details. Agents with file access can use
`recovery_points` and `file_restore`. Controlled file operations record changes; shell, Git and external
applications can leave file coverage incomplete.

## Conflicts, drafts and undo

The preview shows conflicts, unsaved drafts and unavailable Hosts. File-only recovery leaves dirty
drafts for review while clean files can proceed. Combined recovery coordinates affected editor buffers.
A completed restore can be undone when its saved state and current files allow it.

After a lost reply, use **Check restore status** in Files. **Continue restore** resumes remaining paths
when available. Multi-Host recovery shows each participating Host; an offline owner can leave the
operation pending.

## Storage capabilities

The built-in recovery provider shares the Host's kernel data root. Remove a named point from its menu
to release it. Storage can reclaim content after its remaining references are released. Replacement
providers can expose their own storage-management controls. [Resources](../resources.md#affected-file-recovery)
