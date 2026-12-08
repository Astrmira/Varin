# Private Rust kernel

Each Application Host owns one packaged `varin-kernel` executable. It combines the resource kernel
with the native Agent runtime, using separate domain authorities inside the same private component.
It has no public TCP server and is shared by Web, Electron and remote Hosts.

The workspace also contains [varin-computer-windows](crates/varin-computer-windows/README.md), a
separate lightweight desktop executable. It shares the toolchain/lockfile, not kernel storage or Agent
ownership, and is built and packaged through the Computer driver platform entry.

- [System architecture](../docs/architecture.md): product processes and state ownership
- [Resources and recovery](../docs/resources.md): source selection, files, processes and journals
- [Agent runtime](crates/varin-runtime/README.md): Catalog, execution, context and provider contracts
- [Host adapters](../packages/web/application-host/lib/kernel/DOCUMENTATION.md): actual consumers

## Build and protocol

The toolchain is pinned by [rust-toolchain.toml](rust-toolchain.toml); dependencies are in Cargo.lock.
From the repository root:

```sh
bun run kernel:check
bun run kernel:build
node scripts/generate-kernel-protocol.mjs --check
```

`kernel:build` stages a release executable with Application Host identity and architecture metadata.
A plain Cargo build uses the crate defaults and is not interchangeable with a verified release artifact.
Packaged Hosts check the adjacent manifest, executable hash and actual PE/ELF/Mach-O architecture.
Electron stages it outside `app.asar`; Web/cloud use their package kernel layout.

[protocol/schema.json](protocol/schema.json) is the private wire source. The generator emits Rust and
TypeScript DTOs. Receiving owners reject malformed/unknown shapes and check domain identity rather
than trusting supplied workspace, Run or operation IDs.

## Transport lifetime

The Host and kernel communicate over authenticated private local control and content channels.
[The protocol schema](protocol/schema.json) defines their messages and stream framing. The Host and
kernel ship together; domain owners retain their own permissions and state. The directory watcher is
a separate kernel helper. [Documents observation](../packages/web/application-host/lib/documents/DOCUMENTATION.md#filesystem-observation)

## Storage and file authority

Rust Storage owns file content, immutable workspace trees, revisions, file leases and recovery
records. It uses its own database and storage format, separate from the Agent Catalog. Supported
stored formats are upgraded by [core.rs](crates/varin-kernel/src/storage/core.rs); operational upgrade
and backup instructions are in [cold backup](../docs/ops/cold-backup.md).

Native Workspace mounts provide isolated working branches with platform filesystem backends.
[Resources](../docs/resources.md#immutable-workingstate--native-workspaces) describes their user
behavior and supported platforms. The kernel modules below own their underlying state.

| Entry | Responsibility |
| --- | --- |
| [workspace_files.rs](crates/varin-kernel/src/storage/workspace_files.rs) | Immutable file content and working ranges |
| [workspace_session.rs](crates/varin-kernel/src/storage/workspace_session.rs) | Branch filesystem sessions |
| [workspace_metadata.rs](crates/varin-kernel/src/storage/workspace_metadata.rs) | Filesystem metadata and identities |
| [workspace_resources.rs](crates/varin-kernel/src/workspace_resources.rs) | Mounts, leases and publication |
| [workspace_adoption.rs](crates/varin-kernel/src/storage/workspace_adoption.rs) | Import of physical directories |
| [workspace backend](crates/varin-kernel/src/workspace_backend.rs), [mount adapters](crates/varin-kernel/src/workspace_mount) | Platform mount capabilities and callbacks |

Mounts require the selected platform component. FUSE supports hard links; WinFsp does not. Mounted
metadata preservation does not provide complete ACL enforcement. Unsupported native names, reparse
data and resource-fork operations are reported by the relevant backend. [macOS workspace driver](../packages/workspace-driver/macos/README.md)

Host Documents admits roots and coordinates editor buffers. Rust file owners handle physical reads,
writes, moves and recovery against those admitted roots.

## Process authority

[process/](crates/varin-kernel/src/process) and [storage/process_resources.rs](crates/varin-kernel/src/storage/process_resources.rs) own admitted pipes/PTYs, raw channel output, sequence-bound
input, resize, kill, release and durable process outcomes. A guardian is the same executable in another
mode and has no SQLite connection. Windows uses named kill-on-close Jobs; Linux uses managed sessions
with subreaper tracking; other Unix platforms retain their supported session observation.

Input and resize have independent ordered queues. Output applies bounded backpressure and termination
does not wait for the observer to consume all bytes. Releasing output retains an identity tombstone.
Active or unknown processes continue protecting their physical execution directory.

Grant retirement closes the old caller while retaining valid stopped-process provenance. Explicit
revocation remains denied; operation-owned grants can outlive their creating Run until actual resource
and receipt drain. Unproven old-epoch exits remain unknown, including after a Host transport failure.
This is lifecycle management, not a hostile-code sandbox or a physical power-loss guarantee.

## Compute and runtime

Native compute reads one admitted source class: immutable pin, live root or fixed objects. It provides
inventory, bytes, search and tree-sitter structure/chunks through bounded cursors with backpressure.
Cancellation reaches traversal/parser work and reader references release only on actual completion.
Live hits carry the observed revision; a scan fingerprint identifies sorted paths, not atomic file bytes.

The Host retains request policy, tokenizer-aware packing, LSP protocol, embeddings, vector/knowledge
stores and product coordination. The separate `varin-runtime` crate implements the Agent Catalog/engine and provider contracts.
Compute and conversation execution retain distinct domain owners inside the packaged kernel; a
compute job does not become a model runtime.

## Verification entry points

`bun run test:rust` runs the default Rust workspace suites under the pinned toolchain; `#[ignore]`
cases do not execute. Host/guardian consumers need built dependencies and a matching absolute
`VARIN_TEST_KERNEL_EXECUTABLE`. `bun run test:kernel` runs Node/Vitest native authority consumers
against a staged release binary, not ignored Rust cases; add `--build` to build that binary first.

To run an ignored case, first verify its current Host fixture and prerequisites, then use
`cargo test --manifest-path kernel/Cargo.toml -p varin-kernel --lib FILTER --locked -- --ignored`.
A missing retired fixture is an unverified boundary, not permission to restore an obsolete runtime
or claim coverage from the default Cargo pass.

Choose focused cases for the changed owner. Native components, controlled providers, Host IPC,
real OS processes, installed products and physical remote machines establish different facts.
A pass in one category is not evidence that the others ran. See [development](../docs/development.md)
for commands and CI selection.

## File text representation

[text.rs](crates/varin-kernel/src/text.rs) and [codecs](crates/varin-kernel/src/text/codecs.rs) own the
shared strict codec catalog, aliases, detection and serialization. Documents and native tools consume
that catalog rather than maintaining encoding whitelists. Pure text RPCs use the existing body workers
and streaming transport; they are neither a second writer nor a whole-file frame limit.

The [file representation contract](../docs/resources.md#file-admission-text-encoding--observation) describes detection priority,
version binding, paging and conversion. A guess must decode the entire stream. Encoders reject
unmappable characters; edits preserve original raw segments, codec, BOM and line endings where possible.
A bounded diff may coarsen a replacement, never truncate or silently substitute text. Stateful and
multi-scalar codecs use real decoder boundaries, not guessed byte-width tables; late legacy pages may
still cost O(offset). Recovery before-images remain original bytes.

Format evidence is committed with the original operation and current source/path fact in Storage.
Receipt release cannot resurrect an older same-byte codec choice. Disposable scoped projections reuse
evidence only while the raw hash matches; they do not create a document database or global hash map.
WorkingResult publication freezes matching base/child formats with the actual branch/revision/root.
Source cleanup releases the associated facts using canonical Storage identity even if its physical view
has gone. `file.text.conversions` exposes scoped metadata; Host reconciliation separately checks current
bytes and the original user-choice revision.

## Fixed file attachments

[storage/object_views.rs](crates/varin-kernel/src/storage/object_views.rs) owns one-file read-only execution views. Worker I/O does not hold the
Storage actor, and files are copied rather than hard-linked to immutable object storage. Each view
retains the exact source record, current generation and actual Run or external consumer; release
waits for real process exit and preserves unexpected or modified files.

`file.capture` can retain a fixed version for an attachment. Ordinary file edits change the workspace;
explicit file delivery captures an attachment for the recipient. `file_read` accepts
an authorized reference even without a physical Source, while path reads keep their original grant
checks. `resource_read` exposes content and execution-path views through the frozen resource owner.
