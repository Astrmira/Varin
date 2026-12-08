# Varin CLI Module Map

The published `varin` CLI is built from [cli.ts](../cli.ts). It connects to the Application Host for
conversation and service operations. `--json` returns machine-readable results; `--quiet` gives concise
output. Command syntax and options are available through `varin --help`.

## Commands

- `serve`, `stop`, `restart`, `status` and `logs` manage Host processes.
- `thread`, `schedule`, `models` and `projects` manage work through the selected Host.
- `connect-url`, `tunnel` and `external-access` manage connection and access workflows.
- `startup` and `update` manage local startup and installed package updates.
- `supervisor` runs or controls the local Host supervisor. [Supervisor commands](../../../../docs/ops/cloud-deployment.md#application-host-parking-posix)

## Shared Runtime

[cli-runtime.ts](cli-runtime.ts) provides authenticated API access; [cli-args.ts](cli-args.ts) owns
argument parsing and help. Other modules own process, paths, network and startup integration.
