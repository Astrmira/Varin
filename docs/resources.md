# Resources, Files, Processes & Recovery

Navigation projects, Threads, Sources (what bytes an execution reads), and Resource Hosts (where side effects run) are independent concepts. A conversation needs no project to use files/commands, and can explicitly target another connected Host's Source.

Key owners: [Documents](../packages/web/application-host/lib/documents/DOCUMENTATION.md) · [WorkingState](../packages/web/application-host/lib/workspace/working-state) · [native-workspaces.ts](../packages/web/application-host/lib/kernel/native-workspaces.ts) · [workspace_resources.rs](../kernel/crates/varin-kernel/src/workspace_resources.rs) · [process](../packages/web/application-host/lib/process/DOCUMENTATION.md) · [recovery](../packages/web/application-host/lib/recovery/DOCUMENTATION.md) · [computer](../packages/web/application-host/lib/computer/DOCUMENTATION.md).

## Immutable Attachments

- An attachment is a version-pinned read handle held by its owner — not a public URL, file hash, or directory grant. Host `thread-attachments` resolves uploads/materials/captures; Rust Storage holds immutable blobs/records; Catalog stores typed links only.
- Arbitrary binary formats stream without format whitelists (`attachment-stream` transfers blobs in one HTTP response across Hosts with hash/length verification). `file.capture` commits read receipt + retention atomically (`retentionRecordId`).
- Tools read attachments via `file_read({ ref })`, `document_read`, Office tools, or `resource_read` (`content` paged bytes or `path` read-only file on the executing Host). Surviving recipients retain access even if the sender or source file is deleted.

## Browser Resources

- Managed independently of workspaces. Catalog covers embedded Electron browser, Linux desktop browser, configured CDP endpoints (`settings.json`, replacing legacy `VARIN_BROWSER_CDP_*` env vars once saved), and tabs shared via the opt-in Chrome/Edge [browser-connector](../packages/browser-connector/README.md).
- `browser_resources` discovers providers; `browser_tabs` selects tabs; operations bind `(resource, instance, tab)`. Remote views stream owner observations rather than loading a second client iframe.
- Writes serialize per tab; user takeover pauses writes until active calls settle and hands control back cleanly. "View browser" only switches observation; "Use for current task" persists the task's browser preference. Uploads/downloads stream through file/attachment owners — file paths are never sent across devices.

## Model Short Resource References

- Tools return compact Catalog-allocated refs (`file:8`, `proc:4`, `env:2`, `material:7`, `page:6`, `obs:9`) binding exact owner, Source, version/codec, or control epoch. Prose paths, URLs, and symbols are never string-scanned.
- File refs carry `readVersion`, encoding, BOM, and line endings so edits detect conflicts instead of overwriting newer disk state. `nextRead` fixes query + cursor so retries don't advance cursors twice.
- Raw `data` stays intact for UI/audit/export; `model_data` is a one-shot model projection. JSON exports retain descriptors and must be re-localized by a receiving Catalog's resource owner.

## Source Selection & Multi-Location Execution

- **User Files panel** (`/api/resource-files`) uses explicit `(resourceOwner, workspaceId, root)`. A restricted Host opens its workspace root by default. For a paired connection, the target offers shortcuts within both its workspace and the paired directories, and opens the first available location. An unrestricted Host defaults to the user's home directory. Text editing routes through `DocumentsAPI` on the selected Host.
- **Live execution sources.** The working directory sets the starting point for relative paths and commands. Absolute paths follow OS account access unless Host deployment lockdown is enabled. An existing conversation keeps its selected source. A new Bot conversation honors its assigned project or location, otherwise it starts in the Bot home directory. If that directory lies outside the deployment boundary, it starts at the Host workspace root. Other new conversations use the saved Host location or the Host workspace root.
- **Folders dropped into native conversations.** Desktop drops from the local execution device insert a directory reference or the local path. A folder on another device is scanned in the client and streamed on send to the writable live source chosen for the conversation. Imports keep the original directory structure, including empty directories, and publish under `.varin/imports` when all file writes finish. The input carries the resulting directory reference. A retry in the same open draft reuses acknowledged batches, and removing an unsent import cancels its transfer and removes its staging files.
- **Work locations**: Eligible root native Runs use `work_locations({ query })` for saved metadata, pass `location` per call on `file_*` / `process_spawn`, switch future default via `work_location_switch`, and copy/move across devices via `work_location_transfer` (moves verify target write before conditional source delete). A launch with a dormant default resolves its original saved owner only when an operation needs it; `work_locations({ refresh: true })` on that launch explicitly probes configured devices. See [Thread resource admission](../packages/web/application-host/lib/kernel/THREADS.md#dormant-launch-work-locations).
- **Source modes**:
  - `LiveRoot`: Admitted physical directory (saved files; no OS isolation against external writers).
  - `FixedBranch`: Immutable branch/revision; materializes an execution copy on first command (`workspace MCP` still requires explicit execution source).
  - `Materialized`: A physical directory is captured as an immutable baseline. Isolated work uses a mounted branch when available, or a private run directory on Hosts without the filesystem backend. An explicitly selected native workspace keeps its original branch backend.
  - `NativeWorkspace`: Logical `(workspace, branch, subdir)` mounted per Host epoch via WinFsp / FUSE / FSKit / macFUSE (mount path is ephemeral, never persisted).
  - Source-free: Valid when no file/process capability is needed.

## Immutable WorkingState & Native Workspaces

- **Content-addressed trees** (`varin-kernel` Storage): Immutable trees, revisions, SHA-256 blobs, pins, and conditional path ops (`branch.fork`, `branch.path.inspect/apply`, `branch.rename`).
- **Durable record queries**: The kernel decodes get, list, and workspace discovery at admission. Storage filters by owner, thread, run, branch and record type before selecting the page. It loads payloads and retained object references for the returned records only. An older session-owned record still requires its original reader.
- **Durable record changes**: Put and release use typed requests. Storage checks the existing record's owner and type before applying or replaying a change. Releasing a UI record also retires its associated receipts in the same transaction. Retries use the same request digest as older releases.
- **Range-based dirty files**: Partial edits publish immutable `ranges-sha256-...` descriptors referencing base blob slices + new appended bytes (flat single-level slice refs, no deep ancestor chains), avoiding full-file rewrites on fork/publish.
- **Native Workspace mounts**:
  - Backends: Windows **WinFsp** (local UNC + single shared user drive letter per kernel), Linux **FUSE** (writeback cache only when `FUSE_HAS_SYNCFS` is truly supported), macOS **FSKit** (preferred) / **macFUSE** (`libfuse3`). Missing backend fails fast at preflight with `workspace_backend_unavailable` — never silently downgrades to `shared`.
  - Windows confirms release of its original drive mapping before refreshing Explorer. macOS mounts internal volumes with `nobrowse`. On Unix the kernel reconciles its prior mount generations against the OS mount table and removes empty mount directories. Project settings observe the current mount without opening one. If a backend refuses to detach, inspection retains the reason on the original workspace.
  - Preserves permissions, timestamps, xattrs, Windows security descriptors, and symlinks/junctions in a paired metadata branch. `workspace.adopt` imports initial physical trees using APFS clone / Linux reflink CoW where supported.
  - The private metadata root indexes namespace entries, directory identities, inodes, and hard-link groups. Typed values live in `workspace_file_metadata`. Forks share immutable roots, and a subtree fork only exposes links inside its namespace. Retained revisions, results, and pins keep their roots reachable after the source branch is removed. Tree readers share the committed-node cache; deep maintenance reads the stored nodes and verifies their hashes. See [Storage upgrades](architecture.md#state-ownership) and [UUID index measurements](performance.md#virtual-workspace-uuid-indexes).
  - Mount/unmount, sealing, and I/O run on worker threads so Storage stays responsive to mount callbacks. Closing a session closes new opens first and waits for real OS handles to drain.
  - Implementation & real-mount tests: [kernel/README.md](../kernel/README.md).

## File Admission, Text Encoding & Observation

- **Admission & leases**: Host Documents owns root admission/revisions/Surface coordination. Rust Storage owns canonical exact/subtree leases and physical I/O (including symlinks and case folding). Registration, leases and journal inspection retain typed requests and the original revocable file authority. Waiting leases recheck physical identity before admission. Journal listing selects the requested page in Storage and sends only those entries for inspection. Heavy file I/O, hashing, and edits run on workers outside the Storage control thread.
  - Editor save, move, and delete use a typed Storage operation under the admitted workspace lease. The native result carries the committed revision or a request to refresh the conflicting state. A move reuses the committed byte revision and length for the destination. A retry of the original request returns its recorded receipt even if the path has since been reused. See [Documents mutations](../packages/web/application-host/lib/documents/DOCUMENTATION.md).
  - Lease path resolution reuses the short I/O pool. Capture body hashing and storage use a separate pool, and waiting leases remain on the Storage owner. Recovery creates operation rows from typed file plans and retains the original request and receipt encoding for replay.
  - File effects carry typed paths, revisions, leases and journal ownership through admission and execution. Storage encodes journal and format intent for the persisted request digest, so ongoing and historical operations keep their original replay identity.
  - Metadata scans retain their initial grant through worker completion. Recovery resolves entries and change rows against the original owner, filters turn history in SQLite, and reads checkpoint pages directly from Storage.
  - Recovery turns, checkpoints and file changes enter Storage as typed transitions. Cached transition receipts are checked against the original owner first. Historical digest fields are projected only for replay.
- **Observation & capture reuse**: OS watchers emit invalidation hints only (Linux inotify narrows directory rescanning; Windows rescans full inventory). [capture_resources.rs](../kernel/crates/varin-kernel/src/storage/capture_resources.rs) reuses verified blobs only when native file identity + change time + object hash all match.
- **File tools contract**:
  - `file_read`: Defaults to 64 KiB byte pages (or mutually exclusive 1-based `startLine`/`endLine`), returning a scoped `file:N` observation. Its version covers the raw bytes and length, including for partial reads. An encoding override travels with the observation.
  - `file_edit({path, edits})` checks each `oldText` against the current file under its write lease. Each must match exactly once. The edit preserves changes outside those matches and reports when the file had changed since the branch last observed it.
  - `file_write({path, content})` creates a missing file or replaces the version the branch last read or wrote at the same source and path. Use `mode: "create"` for a missing target or `mode: "replace"` for an existing one. Read the current path before retrying a conflicting or unobserved overwrite. For either mutation, a `ref` or an explicit `readVersion` pins the change to that version.
  - Path-based writes and edits use the latest successful observation in the active conversation history. Forks and rewinds use the file version visible at the selected point. Read the file if that history has no observation. The write still checks for changes on disk. Historical refs pin their original versions. Path-based edits and automatic version selection for writes on a remote resource require an updated Resource Node.
  - Each successful change returns a new ref and participates in turn recovery. To attach a fixed copy, use `deliver_file` in chat, or pass `attachments` to `send` or `dispatch`.
  - Live text saves recheck the observation under the file lease and publish using a same-directory temporary file. Creating by path or by an observed missing ref cannot replace an existing entry. Permission changes alone keep a content ref usable. A recorded turn retains the first before-image and the latest after-image for restore and undo. Frozen declarations and historical file-state tokens keep their original interpretation.
  - `file_list`: Interleaves multi-directory recursion, respects `.git`/`node_modules`/`.worktrees`/gitignore on recursive discovery (explicit paths enter ignored dirs), and returns `emptyResult` hints rather than silently dropping filters.
- Explicit encoding selections follow the file through subsequent edits, recovery and branch operations. A plain ASCII file with no BOM, declaration or saved choice uses the configured file encoding or UTF-8. Editing a file leaves the project-wide encoding settings alone.
  Storage looks up encoding choices by file, branch or recovery point in SQLite. Opening a catalog reads the indexed sequence watermark. Installing the query indexes on an older catalog is a one-time cost.
- **Unified Rust text codecs**: Shared by Documents, Agent file tools, and Compute (UTF-8, UTF-16 LE/BE with BOM, GB18030/GBK/`gb2312-strict`, Big5, Shift-JIS/EUC-JP/ISO-2022-JP, EUC-KR, Windows/ISO-8859/KOI8/Mac). Detection checks explicit config → BOM → header declaration → UTF-8 → project default (`textEncoding.defaultEncoding` / `files` rules) → `chardetng`. Unencodable edits fail with exact location instead of inserting `?`; untouched bytes/line endings are preserved.

## Processes, Shells & Operation Lifetime

- **ProcessManager / guardian**: Separate mode of the `varin-kernel` binary owning pipe/PTY, ordered stdin/resize, raw byte spools, and real process-tree cleanup (Windows named Jobs with ConPTY base-handle tracking; Linux managed sessions + subreaper). Kernel exit closes the control pipe and triggers tree teardown.
- **Reading output** (`process_read`):
  - `mode: "text"` (default): Strips ANSI, streams continuous per-channel UTF-8 (or configured `outputEncoding`) with Base64 fallback for binary/invalid sequences.
  - `mode: "raw"`: Exact bytes.
  - `mode: "screen"`: Incremental PTY virtual terminal screen (dimensions, cursor, alt-screen) — no replaying redraw noise.
  - Cursors always count raw bytes (`nextCursor`, `outputSummary`, `outputState: running | finishing | complete | output_error | unknown`). Reading never consumes retained output.
- **Shell environment** (`platform/execution-environment.ts`): Frozen per model request on the actual execution Host. Windows Agent `auto` order: explicit env → Git Bash → `pwsh` → Windows PowerShell → CMD (excludes WSL bash). Direct `[program, ...args]` never concatenates into a shell string. Bundled ripgrep (`resources/tools`) is exposed on PATH without overriding user tools.
- **Stop vs detach**: Closing terminal UI detaches only; `process_stop` requests guardian tree kill and distinguishes `stopping` from confirmed `exited`.

## Affected-File Recovery

- Recovery records only files touched by controlled write/edit/Integration ops (keeping first-before and last-after per user input; never scans whole projects). Shell/Git/external edits mark coverage incomplete without blocking restore of recorded files.
- `recovery_points` & `file_restore` (`current:before`, named/turn checkpoint, or undo) compute expected-current vs target, save safety/redo blobs, and apply conditionally with Documents dirty-buffer barriers.
- When a file restore is interrupted after recording its plan, retrying the same request resumes its unstarted files from their saved safety images. A file with an existing apply intent is reconciled from its original receipt and the disk. The status view reports pending paths, and explicit retry preserves files changed since the recorded safety image.
- **Joint conversation + file recovery**: Persists plan/safety first, commits file phase, then commits Catalog branch navigation (lost nav responses check original command receipt). Multi-Host recovery uses a metadata-only coordinator + per-Host participant journals (recoverable coordination, not cross-Host atomic transaction).
- User workflow: [ops/recovery.md](ops/recovery.md).

## Managed Hosts, Schedules & Computer Use

- **Managed Host routing**: Pins `(coordinator, target Host/connection, Source, invocation)` and re-checks paired-client permissions on the target. Project `scheduled_task` requires whole-project Source access and commits a begin-fence on the asset Host before dispatching ([scheduled-tasks](../packages/web/application-host/lib/scheduled-tasks/DOCUMENTATION.md)).
- **Computer Use**: `ComputerService` owns discovery, resident drivers, single-controller / multi-observer assignments, takeover, and remote routing.
  - **Windows**: Packaged native `VarinComputer.exe` (UIA on dedicated MTA thread; separate capture process; signed manifest verified).
  - **macOS**: Resident Swift bundle (AX, ScreenCaptureKit, CGEvent).
  - **Linux**: X11 AT-SPI / managed desktop / CDP / LibreOffice UNO, plus Wayland RemoteDesktop/ScreenCast portal + PipeWire.
  - `computer_query` and `computer_await` run on the target Host without holding the input lane. Details: [computer/DOCUMENTATION.md](../packages/web/application-host/lib/computer/DOCUMENTATION.md) · [computer-driver/README.md](../packages/computer-driver/README.md).
