# Runtime Acceptance Boundaries

Portable unit tests, mocked providers, and in-memory fixtures prove local logic — not packaged installers, real OS mounts, desktop drivers, or physical multi-Host networks. Select relevant checks below based on what changed; leave unrun scenarios explicitly unverified.

## Real-Environment Checklist

| Area | What must be verified on real targets |
| --- | --- |
| Composer, touch & screen reader | Real IME composition, focus retention, mobile keyboard viewport, swipe vs selection, exit-motion interruption, extension subviews |
| Packaged streaming & reconnect | Disconnect/reopen/stop catches up original history, usage, and tool receipts without replaying work or settling a new Run with an old receipt |
| Native processes & PTY | Platform shells (including PowerShell 5.1), PTY output, descendant tree kill, lost-receipt recovery |
| Native Workspace mounts | WinFsp (Windows), FUSE (Linux), FSKit/macFUSE (macOS): real mount, normal process I/O, checkpoint/fork, writable mmap limits, restart rebind, open-handle drain, failed unmount. Opt-in real-mount tests live in [kernel/README.md](../kernel/README.md) |
| Storage open & Catalog upgrade | Real older Catalog upgrades preserve identity, bodies, queues, and receipts; unknown/corrupt stores fail closed read-only. Storage is verified independently |
| Files, drafts & recovery | Multi-root workspaces, concurrent external edits, editor conflict prompts, real Document Registry + Host + Rust |
| Office documents | [Office workflow acceptance](#office-workflow-acceptance) with the intended engines and desktop applications |
| Multi-Host | Authenticated cross-machine connections, Source routing, remote recovery participants, project scheduling, disconnect cleanup |
| Browser resources | Markdown images, iframe and attachment previews, relative resources, and Monaco workers over direct, relay, and subpath deployments. Switch Hosts with an open preview and check that each request uses the original resource owner. Public URLs and application assets use their own transport |
| Computer Use & VM | Real per-platform observe/query/act/wait, control handback, signed Windows `VarinComputer.exe`, Linux app bridge, KVM/libvirt lifecycle |
| Models & auth | Real provider/cloud accounts, OAuth flows, proxy/DNS/TLS, mid-stream cancellation, unknown usage |
| Local embeddings | Installed Bekko/ONNX runtime, real hardware/weights, actual retrieval quality |
| Interactive content | Real iframe layout/focus/IME/touch, streaming-to-inline handoff without rerunning scripts, real Host/Rust revision conflicts, branch snapshot isolation, and deletion GC |
| Performance | Cold/warm/concurrent runs on identical builds; targeted recovery must observe real file I/O (no full-project recursive scans) |

## Architecture Verification on Windows

- The Windows source-build run recorded in `24198315c` opened a Storage 22 workspace created by
  `0060d1b1f` with the current kernel and upgraded it to format 25. The workspace identity, original
  UTF-8 BOM and CRLF bytes, and the replayed save receipt were preserved. Focused Storage fixtures
  also covered a detached pin in format 23 and a pending write in format 24.
- The two source revisions discovered one another's Resource Node and read a file over authenticated
  direct HTTP in both directions. The Windows run also exercised a real WinFsp mount, process file
  access and fork isolation. A built Web workbench loaded and started its Monaco diff worker in Chrome.
  See the [document operation measurements](performance.md#durable-document-operations-on-windows).
- Actual FUSE and FSKit mount behavior, physical mobile and relay flows, and recovery across released
  versions remain separate checks. [CI](../.github/workflows/ci.yml) prepares FUSE for Linux native
  tests and checks the FSKit build, workspace metadata and native callbacks on macOS.

## Office Workflow Acceptance

Use real files for a Word revision with comments, an Excel update with formulas and charts, and a
PowerPoint copy made from a previous deck. Open the outputs in the intended application and check
the visible changes, recalculation, and any repair prompts. Compare untouched parts for package-only
edits and verify the recorded versions through Recovery.

Exercise legacy and template conversions with both VBA-preserving and macro-free outputs. Check
rendering and field updates with the engines installed on the target Host. On a supported interactive
desktop, verify operations on an already-open document and the separate save step. Keep cold and
warm engine timings separate when measuring startup or render performance. Record read calls,
returned text size, and edit round trips for workflow performance comparisons.

## Recording Evidence

When reporting acceptance results, record the commit/artifact, OS/arch, source configuration, exact commands/steps, and clearly separate **passed**, **failed**, **skipped**, **blocked (e.g. sandbox EPERM)**, and **not run**. Never combine portable test counts into a global release sign-off. See [development.md](development.md#verification) for test entrypoints.
