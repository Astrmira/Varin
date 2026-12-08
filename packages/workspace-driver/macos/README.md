# Native workspace executor

`VarinWorkspace.app` provides a macOS control executable and an FSKit extension for Native Workspace
mounts. The control executable supports macOS 13 and later; FSKit requires macOS 26 or later. An
installed macFUSE VFS backend can serve older systems. Rust Storage owns workspace contents and revisions.

Project settings can open System Settings so the user can enable **Varin Workspace** under General →
Login Items & Extensions → File System Extensions. Each Host needs its own enabled filesystem backend.
[Native Workspace resources](../../../docs/resources.md#immutable-workingstate--native-workspaces)

Build with Xcode and macOS SDK 26 or later:

```sh
node packages/workspace-driver/macos/build-helper.mjs <owned-staging-directory> [arm64|x64]
```

Distribution signing uses `VARIN_WORKSPACE_SIGN_IDENTITY` and `VARIN_WORKSPACE_PROVISIONING_PROFILE`.
[FSKit](https://developer.apple.com/documentation/fskit/) · [FSClient](https://developer.apple.com/documentation/fskit/fsclient)
