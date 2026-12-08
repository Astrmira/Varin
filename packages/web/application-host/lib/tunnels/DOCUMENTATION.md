# Tunnels Module Documentation

The Host manages Cloudflare, ngrok and self-hosted ingress connections. It owns provider configuration,
credentials, connection status and lifecycle. [External access deployment](../../../../../docs/ops/REVERSE_PROXY.md)

## Entrypoints and structure

| Responsibility | Entry |
| --- | --- |
| Tunnel service and providers | [index.ts](index.ts), [registry.ts](registry.ts), [providers](providers) |
| Executable discovery and install guidance | [executable-search.ts](executable-search.ts), [install-help.ts](install-help.ts) |
| Saved configuration and API | [managed-config.ts](managed-config.ts), [routes.ts](routes.ts) |

## Guarded-listener integration boundary

The existing-proxy adapter uses a Host-owned guarded listener. Self-hosted access can use that adapter
or a configured FRP client. Public HTTPS verification reports whether the selected Host is reachable.
Browser pairing and device authorization belong to the authentication owner.

## Public exports (`routes.ts`)

`createTunnelRoutesRuntime` provides `registerRoutes` and `startTunnelWithNormalizedRequest`.

## Self-hosted management

Users can save, enable, disable and retry an entry. Settings distinguishes saved configuration from
the active connection and offers an explicit apply action for pending changes. Managed FRP supports
Windows, Linux and macOS; component installation and reconnection status appear in Settings.
