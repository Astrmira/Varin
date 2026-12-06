# Cold Backup & Isolated Recovery

`scripts/cold-backup.mjs` provides a Linux ops CLI to copy declared roots completely, verify SHA-256 manifests, and restore into a fenced directory that blocks accidental Application Host startup. It does **not** replay WALs, migrate schemas, or perform live hot snapshots.

## Prerequisites & Scope

1. **Stop all writers first** (disable Docker/systemd auto-restart): Host, user commands, editors, external harnesses, and anything touching workspaces. Wait for confirmed exit (if shutdown reported `incomplete`, ensure the supervisor killed the process tree). Leave WAL and `.publish` files intact — they are crash-recovery inputs.
2. `--writers-stopped` is an operator assertion (the script sets a startup fence during copy and checks metadata/hash drift, which cannot substitute for actually stopping writers).
3. Include the entire `VARIN_DATA_DIR` (Rust Storage, Agent Catalog + ContentStore, KnowledgeStore, `hostId`, extensions, auth/pairing — treat the whole backup as secret-bearing). Declare external mounts (`workspaces`, `ssh`, `cloudflared`, linked Git common dirs) via `--scope name=dir`. Roots must not overlap; absolute/escaping symlinks, sockets, FIFOs, and devices are rejected.

```sh
node scripts/cold-backup.mjs create \
  --data-dir /srv/varin/data/varin \
  --scope workspace=/srv/varin/workspaces \
  --scope ssh=/srv/varin/data/ssh \
  --scope cloudflared=/srv/varin/data/cloudflared \
  --output /srv/backups/varin-2026-11-06 \
  --writers-stopped

node scripts/cold-backup.mjs verify --input /srv/backups/varin-2026-11-06
```

Manifests verify file presence, extra files, permissions, symlinks, and SHA-256 digests (`0700` root; hashes are integrity checks, not encryption).

## Supervised Hosts

Put the instance into maintenance at its gateway before stopping services. Pause
new input and upload acceptance and suspend automatic restarts. Stop the
supervisor and wait for a clean stop of the Host and its execution writers.
A parked Host's supervisor still accepts input and files and may wake it for a
schedule, so keep the supervisor stopped for the whole copy.

The complete `VARIN_DATA_DIR` already includes `supervisor-wake`, its wake and
event journal, and `user-inputs.sqlite` with accepted input and staged upload
bytes. Preserve the SQLite sidecars if present. Add any separate Resource Node
workspace and state volumes with `--scope` while their writers are stopped.
An embedding deployment with an external inbox, scheduler or upload store must
pause those writers and coordinate their backup with the same maintenance window.

Verify the backup before resuming service. For disaster recovery, restore the
supervisor journal with the original Host identity and keep the original gateway
route and services fenced until activation. The replacement supervisor can then
reconcile copied inbox receipts against the restored Catalog.

## Isolated Inspection Copy (Default)

```sh
node scripts/cold-backup.mjs restore \
  --input /srv/backups/varin-2026-11-06 \
  --output /srv/isolated/varin-check
```

Writes `.varin-offline-restore.json` before copying data so normal Host startup fails closed. Keep the copy network-isolated when inspecting or testing schema upgrades; inspection copies cannot be promoted via `activate`. Running a live independent clone with a new identity is **not** supported.

## Disaster Recovery of the Original Logical Host

```sh
node scripts/cold-backup.mjs restore \
  --input /srv/backups/varin-2026-11-06 \
  --output /srv/recovery/varin --mode recovery

# Lift the startup fence only after verifying all three operator checks:
node scripts/cold-backup.mjs activate --restored-root /srv/recovery/varin \
  --source-fenced --effects-reviewed --bindings-reviewed
```

Operator checks required before `activate`:
1. `--source-fenced`: Original instance (and any other copy with the same `hostId`) is fenced off and cannot reconnect or restart.
2. `--effects-reviewed`: External side effects after the backup timestamp have been reconciled (`unknown` receipts stay unknown; never auto-replayed).
3. `--bindings-reviewed`: Absolute workspace paths, mounts, SSH/tunnels, model accounts, external harnesses, and schedules match (the tool never rewrites paths inside DBs).

Mount restored scopes at their expected paths and boot the matching Varin release so native owners run normal crash recovery. Regression tests: `node --test scripts/cold-backup.test.mjs`.

## Upgrade from a retired native format

The offline preflight and Host startup identify native formats that need an intermediate release. Stop the original Host and keep a cold backup before opening a writable copy with the intermediate release.

| Store and format | Intermediate release |
| --- | --- |
| Conversation Catalog 78–101 | [Varin 0.9.53](https://github.com/Astrmira/Varin/releases/tag/v0.9.53) upgrades the Catalog to 102. |
| Kernel Storage 23 or 24 from development builds | [Varin 0.9.58](https://github.com/Astrmira/Varin/releases/tag/v0.9.58) upgrades Storage to 25. |

Shut down the intermediate release normally before opening the upgraded data with the current Host. Catalog formats 102–104 and Storage format 22 can upgrade directly. The original backup remains the rollback copy.

## Knowledge stores after upgrading TriviumDB

On first writable use the Host converts older knowledge stores with the bundled TriviumDB migrator. Allow space on the data volume for the temporary copy and verified output. The original checkpointed file group is retained. The active copy is `<name>.store/current/database.tdb` inside the same knowledge directory. Include the entire directory in backups. To roll back Varin, restore its pre-upgrade backup. If conversion is interrupted, reopen the same store with the same Host to resume it.

The semantic inference ledger migrates independently when first used. It reads the legacy
`ledger.tdb` and its committed WAL records, then commits the import to `ledger.sqlite` in the
same directory. Include the SQLite file and its sidecars in the backup. After the switch,
restore a matching pre-upgrade backup to run a release that writes the TriviumDB ledger.

## Legacy TriviumDB 0.8 Knowledge Stores

If Varin reports that a particular store contains only a TriviumDB 0.8 WAL, use **Varin 0.9.53** to create its first checkpoint.

1. Stop Varin and any other writer. Back up the complete data directory, including the WAL at the path in the message.
2. Start 0.9.53 on a separate writable copy of that data. Open the affected Bot or knowledge store for writing, then close Varin normally.
3. Open that copy with the current Varin. Its bundled 0.9.3 migrator converts the checkpoint on first writable access.

An existing 0.8 checkpoint, including one with pending WAL entries, can go directly through automatic migration.
