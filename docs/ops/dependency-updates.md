# Dependency Maintenance

See [development.md](../development.md) and [ops/README.md](README.md).

## Local Patches

- Remaining local `bun-patches/` fixes (e.g. `braces`, `http-cache-semantics`, `sprintf-js`, `deepmerge`, and `bash-language-server` Zod 4 backport) can be removed when a fixed upstream release lands.
- Keep `package.json` overrides and `scripts/cloud-runtime.bun.lock` synchronized so production containers get the exact same security fixes.

## Dependabot Policy

Configured in [.github/dependabot.yml](../../.github/dependabot.yml):

| Ecosystem | Schedule (UTC) | Cooldown |
| --- | --- | --- |
| Bun `/` | Daily 00:00 | 1d patch / 3d minor / 7d major (3d other) |
| Cargo `/kernel` | Daily 01:00 | 1d patch / 3d minor / 7d major (3d other) |
| GitHub Actions `/` | Monday 02:00 | 3d |

- Coupled ecosystems (React, PDF.js/canvas, CodeMirror/Lezer, Vite, ESLint, Electron, Capacitor, SQLite, tree-sitter/Wasmtime/Cranelift, artifact actions) are grouped for joint review; auth, network, native, compiler, and risky `0.x` packages stay ungrouped.
- Update `scripts/trivium-release.json` with the current npm version and its verified release commit. Full Host builds use that revision for the migration executable and the Windows ARM64 addon.
- Security updates bypass normal cooldowns, but note that Dependabot does not yet generate automated security PRs for Bun — handle urgent Bun advisories proactively. Auto-merge stays off.

## Cloud Lockfile

- **Updating production lock**: Whenever runtime dependencies or overrides change, run:
  ```sh
  bun run update:cloud-runtime-lock
  ```
  and review the diff (see [cloud-deployment.md](cloud-deployment.md#building-the-canonical-runtime-directly)).
