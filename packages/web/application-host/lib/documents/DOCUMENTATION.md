# Documents module

The Application Host's Documents authority coordinates revisioned text documents, workspace
registration, file observation and editor buffers. `DocumentsAPI` serves text editors, `FilesAPI`
serves browsing and binary files, and `WorkspaceAPI` serves project, tree, Git and upload operations.
Managed resource views use the selected Host's Documents owner. Monaco provides the desktop/Web editor;
the mobile editor uses CodeMirror.

## Text format ownership

Rust's shared text codecs interpret and serialize file bytes. Reads retain the observed revision,
encoding, BOM and line endings. Saves check the observed version and preserve the file's interpretation
unless the user changes it. Unrepresentable text remains in the editor as an unsaved draft. Explicit
encoding choices are stored in the relevant project settings. [File tools and formats](../../../../../docs/resources.md#file-admission-text-encoding--observation)

## Entrypoints

| Responsibility | Entry |
| --- | --- |
| Document authority, registrations, reads and writes | [authority.ts](authority.ts) |
| Ordered workspace edits | [workspace-edit.ts](workspace-edit.ts) |
| Dirty-buffer snapshots | [surface-snapshot-store.ts](surface-snapshot-store.ts) |
| Authenticated routes | [routes.ts](routes.ts) |
| Extension capability | [capability.ts](capability.ts) |
| Filesystem observation | [watch.ts](watch.ts), [directory-watch.ts](directory-watch.ts) |

## Filesystem observation

Filesystem notifications invalidate document views. The Host observes supported directories through
the native watcher and uses available platform notifications elsewhere. A notification is a hint to
refresh; file revisions and capture are checked by their respective file owners. Changed, unavailable
or disconnected roots remain visible as such.

## Routes

[routes.ts](routes.ts) exposes authenticated document, workspace, watch, dirty-buffer, source-capture
and recovery operations. Source capture can include the selected workspace's unsaved editor buffers.
The captured snapshot stays fixed for the Run that uses it. Text and file contents use the authenticated
body channel; watch events contain resource metadata.

## Ordered workspace edits

Workspace edits coordinate disk changes with open editor buffers. A created file appears on disk;
text edits to an open buffer remain unsaved. Rename updates open document locations, and delete keeps
recoverable drafts. The operation reports conflicts or unavailable editor state and can be undone through
the existing [recovery journal](../recovery/DOCUMENTATION.md).

## Persistence

Workspace registrations belong to the Application Host and retain its identity even when a directory
is temporarily unavailable. Source captures are temporary until admitted work retains their content.
A registered path does not itself grant access; file operations use the selected Host's current root
and resource permissions.
