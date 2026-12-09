# Runtime Acceptance Boundaries

These behaviors show only on real targets; type-checking, the committed tests and CI do not exercise them.

## Real-Environment Checklist

| Area | What only real targets show |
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
