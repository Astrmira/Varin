# macOS native semantic reads

The macOS Computer driver uses Accessibility objects for element observations and semantic actions,
and ScreenCaptureKit for visual capture. Queries can inspect a window or selected subtree; protected
content remains hidden. Virtualized content is limited to what the application exposes to Accessibility.

Semantic actions use the target's supported Accessibility operations. Coordinate input uses the
captured window geometry and focus. Checkbox, selection and scroll actions report available readback.
Waits use the Host's scoped polling. [Computer Use](../../web/application-host/lib/computer/DOCUMENTATION.md)

## Verification

Build the native helper on macOS with `node packages/computer-driver/macos/build-helper.mjs`.
