# @varin/web

Varin's browser, remote, and trusted server runtime.

This package serves the shared Varin UI and owns the trusted Application Host. Native Thread routes
use `@varin/application-client` and `@varin/protocol`; the packaged Rust `varin-kernel` contains the
Agent Catalog and execution runtime. The Host supplies models, credentials, extensions and domain
services without owning another conversation store or execution loop.

The Application Host, shared packages, UI and manifest-verified Rust kernel are one release unit.
Publishing only the browser bundle is not a supported deployment. The canonical cloud builder stages
`packages/web/kernel` and runs release smoke against the assembled runtime.

## Development

From the repository root:

```bash
bun install --frozen-lockfile
bun run dev:web:full
```

Both root development launchers prepare shared package exports before starting consumers, reusing
the build cache. `bun run dev` starts the HMR UI and API; `dev:web:full` waits for the first successful
frontend build before starting the API. Preparation failure or cancellation does not start either.
The Vite proxy preserves browser Host/Origin and upstream forwarding headers for HTTP and WebSockets.
For TLS-terminating Nginx/NPM setup, see [development proxy configuration](../../docs/development.md#reverse-proxy-in-dev-mode).

Or build and start the production-like server:

```bash
node scripts/build-cloud-runtime.mjs --install --no-archive
node artifacts/cloud-runtime/packages/web/bin/cli.js serve --foreground
```

The canonical cloud builder compiles the Application Host, shared packages and Web UI, stages the
Rust executable, and creates the production dependency layout and lockfile.

## Model references and invocation evidence

The Host resolves declared model references through Catalog and the relevant resource owner. Tool
results retain their original data alongside any model-facing projection. Conversation export can
include these recorded references. [Runtime](../../docs/runtime.md)

## Type and test boundaries

`bun run --cwd packages/web type-check` checks Host, client and CLI types. The package `build` prepares
and publishes the Host, kernel, CLI and browser artifacts. See [development](../../docs/development.md)
for test and build commands.

## Generated blocks in the HTML entry points

`index.html` and `mini-chat.html` paint the splash before any module is evaluated, so they cannot
import the modules that define it. They embed generated output instead, between `SPLASH-CSS`,
`SPLASH-MARK`, and `SPLASH-JS` sentinels. After changing anything in
`packages/ui/src/components/ui/varin-splash-*.ts`:

```bash
bun run splash:emit
```

Commit the generated HTML changes with the generator changes.

Desktop and mobile browser startup retire this cover only after the selected workbench has painted,
or a usable authentication/recovery/error view is present. Mobile readiness includes fonts and restored
preferences. Module bootstrap failures write their reason to the cover; React startup failures reveal
the existing error boundary. The handoff preserves the splash's authored exit animation.

## Cloud and remote deployment

Use the Varin container images, Docker Compose, or the atomic SSH deployment helper. Image names,
persistent paths, environment variables, remote configuration, health validation, and rollback
behavior are documented in [Cloud deployment](../../docs/ops/cloud-deployment.md).

## Runtime data

Set `VARIN_DATA_DIR` to choose the persistent data root. The Linux default is
`~/.config/varin`. It contains settings, native Catalog/content data, authentication keys, remote
clients, pairing state, notifications, tunnel state, workspace identity, and document recovery
journals; it must remain outside immutable release directories.

Outbound HTTP(S) connections can reach the executing Host's localhost, LAN and Docker network,
including model gateways such as `http://magpie:3425/v1`. No private-network toggle is required.
The Host's proxy and `NO_PROXY` settings still determine routing; explicit web-domain rules still apply.
Workbench browser previews and screenshot resources also accept explicitly selected intranet targets;
preview registration and forwarding retain their existing session and target-token checks.

Binding beyond loopback requires `VARIN_UI_PASSWORD`. Tunnel tokens and passwords are runtime-only
configuration and must not be placed in package archives or build arguments.

## License

[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Incorporated permissive
material retains the notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Stop and admission contract

Stopping the Host withdraws readiness, stops admitting work and drains its services. Configure the
service manager's grace period for `VARIN_SHUTDOWN_TIMEOUT_MS`. [Host services](application-host/lib/HOST-SERVICES.md)

### Plugin credentials

[credentials/service.ts](application-host/lib/credentials/service.ts) owns plugin credential storage
and authorization flows. Extensions implement their provider-specific authentication.
