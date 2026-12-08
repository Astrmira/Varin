# Git Module Documentation

The Host Git service owns repository status, diffs, branches, worktrees, commits, remotes, merge,
rebase and stash operations. The UI displays staged and working changes separately and provides
explicit stage, unstage, discard and commit actions. [Git service](service.ts)

## Entrypoints and structure

- [service.ts](service.ts) implements repository operations.
- [routes.ts](routes.ts) exposes authenticated `/api/git/*` routes.
- [credentials.ts](credentials.ts), [identity.ts](identity.ts) and [identity-storage.ts](identity-storage.ts)
  manage Git credentials and profiles.
- [project-owner.ts](project-owner.ts) and [project-dispatch.ts](project-dispatch.ts) route project
  operations to the selected resource Host.

## Managed project ownership

Git operates on the selected project's admitted Host and workspace. The resource Host owns its Git
repository, worktrees and credentials. A remote project's navigation path identifies that project;
file and Git operations run on its resource Host.

## Public API

[index.ts](index.ts) and [service.ts](service.ts) define repository, status, diff, branch, worktree,
commit, remote, log, merge, rebase and stash operations. The Host routes expose these to the client.

### Status and Diff Operations

The status distinguishes staged, unstaged and untracked files. A file with both staged and unstaged
changes appears in both sections. A file or hunk can be staged, unstaged or discarded in its selected
scope. A commit uses the staged index.

### Worktree Operations

Users can create and remove worktrees. Managed worktrees live under the Host's data directory, while
Git remains the worktree registry. Creation reports preparation status and failures.

### Merge and Rebase Operations

The Git view provides merge, rebase, continue, abort and conflict details. The Host reports conflicts
and operation failures for the user to resolve.

## Response Contracts

Status, diff, worktree and log types are defined by the service and shared client contracts. Status
includes branch, tracking, staged/working changes and merge/rebase state.
