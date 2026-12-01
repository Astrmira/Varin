import { simpleGit, type SimpleGit, type SimpleGitOptions } from 'simple-git';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalizePathIdentity, normalizePathIdentity } from '../workspace/path-safety.js';
import { buildGitEnv, getGitBinary } from './commands.js';
import type { GitClient, GitFileContext, RepositoryGitContext } from './types.js';

const gitIndexMutationQueues = new Map<string, Promise<void>>();

export const createGit = async (
  directory: unknown,
  { allowUnsafeSshCommand = false, nonInteractiveEditor = false }: {
    allowUnsafeSshCommand?: boolean;
    nonInteractiveEditor?: boolean;
  } = {},
): Promise<SimpleGit> => {
  const baseDir = normalizeDirectoryPath(directory);
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    throw new Error('Git directory is required');
  }

  const env = await buildGitEnv();
  const spawnOptions: SimpleGitOptions['spawnOptions'] & { windowsHide: boolean } = { windowsHide: true };
  const binary = getGitBinary();
  const hasCustomBinary = Boolean(binary.trim() && binary !== 'git' && binary !== 'git.exe');
  const unsafe = hasCustomBinary || allowUnsafeSshCommand || nonInteractiveEditor
    ? {
      ...(hasCustomBinary && { allowUnsafeCustomBinary: true }),
      ...(allowUnsafeSshCommand && { allowUnsafeSshCommand: true }),
      ...(nonInteractiveEditor && { allowUnsafeEditor: true }),
    }
    : undefined;
  const git = simpleGit({
    baseDir,
    spawnOptions,
    binary,
    ...(nonInteractiveEditor ? { allowEnvironment: ['GIT_EDITOR'] } : {}),
    ...(unsafe ? { unsafe } : {}),
  });
  if (env.SSH_AUTH_SOCK && env.SSH_AUTH_SOCK !== process.env.SSH_AUTH_SOCK) {
    git.env('SSH_AUTH_SOCK', env.SSH_AUTH_SOCK);
  }
  return git;
};

export const createGitForGlobalConfig = async (): Promise<SimpleGit> => createGit(os.homedir());

export const normalizeDirectoryPath = (value: unknown): string => {
  if (typeof value !== 'string') {
    return '';
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  if (trimmed === '~') {
    return os.homedir();
  }

  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }

  return trimmed;
};

export const normalizePath = (value: unknown): string => {
  const normalized = normalizeDirectoryPath(value);
  if (typeof normalized !== 'string') {
    return '';
  }
  return normalized.replace(/\\/g, '/');
};

export const withGitIndexMutationQueue = async <Result>(directory: unknown, task: () => Promise<Result>): Promise<Result> => {
  const directoryPath = normalizeDirectoryPath(directory);
  if (!directoryPath) return task();
  let index = directoryPath;
  try {
    const git = await createGit(directoryPath);
    index = await resolveGitInternalPath(directoryPath, git, 'index');
  } catch {
    // Keep the existing directory fallback for callers outside a worktree.
  }
  const canonical = await canonicalizePathIdentity(index, { allowMissing: true }).catch(() => index);
  const key = normalizePathIdentity(canonical);

  const previous = gitIndexMutationQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  const tail = current.then(() => undefined, () => undefined);
  gitIndexMutationQueues.set(key, tail);

  try {
    return await current;
  } finally {
    if (gitIndexMutationQueues.get(key) === tail) {
      gitIndexMutationQueues.delete(key);
    }
  }
};

export const normalizeFilePathList = (paths: unknown): string[] => Array.from(new Set(
  (Array.isArray(paths) ? paths : [paths])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
));

export const validateRepositoryFilePaths = (directoryPath: string, filePaths: string[]): void => {
  const repoRoot = path.resolve(directoryPath);

  for (const filePath of filePaths) {
    const absoluteTarget = path.resolve(repoRoot, filePath);
    if (!absoluteTarget.startsWith(repoRoot + path.sep) && absoluteTarget !== repoRoot) {
      throw new Error(`Path is outside repository: ${filePath}`);
    }
  }
};

export const toGitPath = (value: string): string => value.replace(/\\/g, '/');

export const isInsideOrSameDirectory = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const resolveGitRepositoryRoot = async (directoryPath: string, git: GitClient): Promise<string> => {
  const topLevel = await git.raw(['rev-parse', '--show-toplevel']);
  const normalizedTopLevel = topLevel.trim();
  return path.isAbsolute(normalizedTopLevel)
    ? path.resolve(normalizedTopLevel)
    : path.resolve(directoryPath, normalizedTopLevel);
};

export const createRepositoryGitContext = async (
  directory: unknown,
  options?: Parameters<typeof createGit>[1],
): Promise<RepositoryGitContext> => {
  const directoryPath = normalizeDirectoryPath(directory);
  if (typeof directoryPath !== 'string' || !directoryPath.trim()) {
    throw new Error('Git directory is required');
  }
  const directoryGit = await createGit(directoryPath, options);
  const repoRoot = await resolveGitRepositoryRoot(directoryPath, directoryGit);
  const git = path.resolve(directoryPath) === repoRoot ? directoryGit : await createGit(repoRoot, options);
  return { directoryPath, directoryGit, repoRoot, git };
};

export const resolveGitInternalPath = async (repoRoot: string, git: GitClient, gitPath: string): Promise<string> => {
  const resolved = await git.raw(['rev-parse', '--git-path', gitPath]);
  return path.resolve(repoRoot, resolved.trim());
};

export const resolveGitFileContext = async (
  directoryPath: string,
  git: GitClient,
  filePath: string,
  repoRootOverride: string | null = null,
): Promise<GitFileContext> => {
  const repoRoot = repoRootOverride || await resolveGitRepositoryRoot(directoryPath, git);
  const candidates = Array.from(new Set([
    path.resolve(repoRoot, filePath),
    path.resolve(directoryPath, filePath),
  ]));

  for (const absolutePath of candidates) {
    if (!isInsideOrSameDirectory(repoRoot, absolutePath)) {
      continue;
    }

    const repoPath = toGitPath(path.relative(repoRoot, absolutePath));
    const worktreeEntry = await fs.lstat(absolutePath).catch(() => null);
    const isSymbolicLink = worktreeEntry?.isSymbolicLink() ?? false;
    const existsInWorktree = worktreeEntry?.isFile() || isSymbolicLink;
    const existsInIndex = await git.raw(['cat-file', '-e', `:${repoPath}`]).then(() => true).catch(() => false);
    const existsInHead = await git.raw(['cat-file', '-e', `HEAD:${repoPath}`]).then(() => true).catch(() => false);

    if (existsInWorktree || existsInIndex || existsInHead) {
      return {
        absolutePath,
        repoPath,
        repoRoot,
        isSymbolicLink,
      };
    }
  }

  throw new Error('Invalid file path');
};
