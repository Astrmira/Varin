# GitHub Module Documentation

The Application Host owns GitHub accounts, repository resolution and pull request status.
[UI stores](../../../../ui/src/stores/DOCUMENTATION.md#usegithubprstatusstorets) project the selected Host's results.

## Entrypoints and structure

| Responsibility | Entry |
| --- | --- |
| Auth and accounts | [auth.ts](auth.ts), [device-flow.ts](device-flow.ts) |
| GitHub client | [octokit.ts](octokit.ts) |
| Repository and PR lookup | [repo/index.ts](repo/index.ts), [pr-status.ts](pr-status.ts) |
| Authenticated API | [routes.ts](routes.ts) |

## Public exports

Auth supports listing, selecting, saving and removing accounts. Device flow starts and exchanges an
OAuth code. Repository helpers parse GitHub SSH/HTTPS remotes and resolve a directory's repository.
[index.ts](index.ts) exports the current interfaces.

## Auth storage and config

Credentials live in the Host's data directory. Client ID and scopes can come from environment values,
settings or defaults. The active account owns its GitHub client.

## PR integration overview

The Git view resolves a branch's PR using its remotes, tracking relationship, forks and upstreams.
It displays PR status, checks and mergeability. A disconnected account or unavailable PR is reported
in the view.
