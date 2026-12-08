# @varin/extension-host

The Application Host owns the extension catalog, installation, enablement, capability grants and
service routing. It materializes npm, Git, local-directory and built-in sources as managed artifacts.
Extensions can contribute Host services and Surface entrypoints. Brokered Host extensions run in
child processes; trusted-native extensions run in the Host. See [extension architecture](../../docs/extensions.md)
and the [authoring guide](../../docs/ops/varin-extension-authoring.md).

Managed Surface source entrypoints are bundled by the Host; a self-contained `.cjs` browser bundle
can be supplied directly. Distribution-owned extensions use the same catalog and service lifecycle.
Declarative built-ins can be prepared on demand. Installing an extension does not enable it or grant
its requested capabilities.

Service routing selects implementations for the current scope. Prepared service handles retain their
selected generation while an accepted call is active. Replacement prepares a candidate before making
it selected; failed preparation leaves the current selection available. Explicit disablement or
revocation withdraws the corresponding capabilities. Dependency declarations specify their realms,
so Surface-only dependencies do not prevent headless Host activation.

Contract discovery exposes declared services, UI slots, schemas and source metadata without activating
a provider. An authorized `read/source` request reads package-relative source from the selected or
candidate artifact. Host capability calls are scoped to the extension and its reviewed grants.
Agent-authored packages enter the same installation and review flow.

## Explicit Host/Surface update groups

An extension can declare `manifest.updateReadiness.surfaceEntrypoints` to coordinate a Host update
with named Surface entrypoints. The current selection remains active while a candidate waits for the
required Surface. Trusted-native updates that cannot run alongside the existing module require an
explicit restart handoff. The management UI shows pending, applied and failed update states.

## Direct release delivery

`ExtensionReleaseManager` obtains GitHub Release or npm metadata and previews a package before
installation. The preview checks package identity and archive contents without executing its entrypoint.
An uploaded archive can also be previewed. A new installation starts disabled; an update remains a
candidate until its permissions are reviewed and it is applied. See [extension authoring](../../docs/ops/varin-extension-authoring.md).

## Durable source bindings

Event-source extensions receive events using their selected connection and account. The Host owns the
listener and credentials; Catalog owns the accepted event cursor. Arrangements for the same user and
account can share a listener. Managed Host arrangements use the authenticated connection to their
original source. Bot schedules and event watches expose the resulting work in the conversation.
