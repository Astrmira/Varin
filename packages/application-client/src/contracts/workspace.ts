import type {
  CreateGitCommitOptions,
  GitCommitResult,
  GitLogOptions,
  GitLogResponse,
  GitPullResult,
  GitPushResult,
  GitRemote,
  GitStatus,
} from './git.js';
import type { SettingsPayload } from './settings.js';
import type { WorkFocusId } from '@varin/protocol';

export interface FileListEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
  modifiedTime?: number;
}

export interface DirectoryListResult {
  directory: string;
  entries: FileListEntry[];
}

export interface FileSearchQuery {
  directory: string;
  query: string;
  maxResults?: number;
  includeHidden?: boolean;
  respectGitignore?: boolean;
}

export interface FileSearchResult {
  path: string;
  score?: number;
  preview?: string[];
}

export interface CommandExecResult {
  command: string;
  success: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
}

interface ListDirectoryOptions {
  respectGitignore?: boolean;
}

export interface FileReadOptions {
  allowOutsideWorkspace?: boolean;
  outsideFileGrant?: string;
  optional?: boolean;
  directory?: string;
}

/** Browse, binary preview, and tree CRUD. Text content is DocumentsAPI. */
export interface FilesAPI {
  getHomeDirectory(): Promise<string>;
  listDirectory(path: string, options?: ListDirectoryOptions): Promise<DirectoryListResult>;
  search(payload: FileSearchQuery, options?: { signal?: AbortSignal }): Promise<FileSearchResult[]>;
  createDirectory(path: string, options?: { allowOutsideWorkspace?: boolean }): Promise<{ success: boolean; path: string }>;
  statFile?(path: string, options?: FileReadOptions): Promise<{ path: string; isFile: boolean; size: number; mtimeMs?: number }>;
  readFileBinary?(path: string, options?: FileReadOptions): Promise<{ dataUrl: string; path: string }>;
  readOffice?(path: string, input: Omit<import('@varin/protocol').OfficeReadRequest, 'path' | 'snapshotId'> & { expectedRevision?: string }, options?: FileReadOptions & { signal?: AbortSignal }): Promise<import('@varin/protocol').OfficeReadResult>;
  delete?(path: string): Promise<{ success: boolean }>;
  rename?(oldPath: string, newPath: string): Promise<{ success: boolean; path: string }>;
  revealPath?(path: string): Promise<{ success: boolean }>;
  execCommands?(commands: string[], cwd: string): Promise<{ success: boolean; results: CommandExecResult[] }>;
  downloadFile?(path: string, options?: FileReadOptions & { signal?: AbortSignal }): Promise<void>;
}

/** Read-only capability facts from the resource Host; a mount confirms readiness separately. */
export interface WorkspaceBackendStatus {
  backend: string;
  platform: string;
  architecture: string;
  hostId?: string;
  dependenciesReady: boolean;
  mountCompiled: boolean;
  reason: string | null;
  detail: string | null;
  helpUrl: string;
  canOpenSettings?: boolean;
  builtInExtension?: { ready?: boolean; reason?: string; detail?: string };
}

export interface VersionedProjectWorkspace {
  workspaceId: string;
  executionWorkspaceId: string;
  branchId: string;
  adoptionOperationId: string;
  state: 'preparing' | 'ready' | 'disabled';
}

export interface ProjectSourceBinding {
  resourceOwner: import('@varin/protocol').SourceResourceOwner;
  /** Opaque identity registered by the selected Host’s Documents owner. */
  workspaceId: string;
}

export interface ProjectEntry {
  /** Omitted bindings retain the original local-Host meaning. */
  source?: ProjectSourceBinding;
  id: string;
  /** Default execution folder. Project membership does not restrict file access. */
  path: string;
  /** Other folders explicitly included in this project and its background index. */
  additionalPaths?: string[];
  /** Logical source only. Mount paths and generations belong to the current Host. */
  versionedWorkspace?: VersionedProjectWorkspace;
  label?: string;
  icon?: string | null;
  iconImage?: {
    mime: string;
    updatedAt: number;
    source: 'custom' | 'auto';
  } | null;
  iconBackground?: string | null;
  color?: string | null;
  defaultModel?: string;
  /** Captured by newly created conversations unless they provide an explicit work focus. */
  defaultWorkFocus?: WorkFocusId;
  addedAt?: number;
  lastOpenedAt?: number;
  sidebarCollapsed?: boolean;
}

/** A bookmark is an address, not a grant. Project locations follow their registration;
 * folder locations retain the exact source owner and its opaque workspace identity. */
export type WorkspaceLocation =
  | { kind: 'project'; id: string; projectId: string }
  | ({ kind: 'folder'; id: string; name: string; path: string } & ProjectSourceBinding);

export interface WorkspaceGitSummary {
  isRepository: boolean;
  branch: string | null;
  isClean: boolean;
  dirty?: number;
  ahead?: number;
  behind?: number;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
  modifiedAt: string;
  mtimeMs: number;
  isProject?: boolean;
  git?: WorkspaceGitSummary | null;
  children?: WorkspaceEntry[];
}

export interface WorkspaceRootInfo {
  root: string;
  relativeRoot: string;
  exists: boolean;
  mtimeMs: number;
  limits: {
    maxReadBytes: number;
    maxUploadBytes: number;
    maxDownloadBytes?: number;
    maxDownloadFiles?: number;
    maxArchiveBytes?: number;
    maxExtractBytes?: number;
    maxExtractFiles?: number;
    archivePreviewLimit?: number;
  };
  features: {
    lockdown: boolean;
    trash: boolean;
    customCommands: boolean;
  };
  separator: string;
}

export interface WorkspaceListResult {
  path: string;
  relativePath: string;
  entries: WorkspaceEntry[];
}

export interface WorkspaceMutationResult {
  success: boolean;
  entry: WorkspaceEntry;
}

export interface WorkspaceDeleteResult {
  success: boolean;
  trashed: boolean;
  trashPath?: string;
}

export type WorkspaceUploadFile = File | {
  name: string;
  contentBase64: string;
};

export interface WorkspaceUploadResult {
  success: boolean;
  entries: WorkspaceEntry[];
}

export interface WorkspaceProjectOpenResult {
  success: boolean;
  project: ProjectEntry;
  settings: SettingsPayload;
}

export type WorkspaceGitStatus = GitStatus & {
  isGitRepository?: boolean;
};

export interface WorkspaceGitCloneOptions {
  url: string;
  branch?: string;
  directoryName?: string;
}

export interface WorkspaceGitCloneResult {
  success: boolean;
  stdout?: string;
  stderr?: string;
  directoryName?: string | null;
}

export interface WorkspaceArchivePreviewEntry {
  path: string;
  type: 'file' | 'directory';
  size: number;
}

export interface WorkspaceArchivePreview {
  archive: WorkspaceEntry;
  format: 'zip' | 'tar' | 'tgz';
  entries: WorkspaceArchivePreviewEntry[];
  totalFiles: number;
  totalDirectories: number;
  totalBytes: number;
  truncated: boolean;
}

export interface WorkspaceArchiveExtractRequest {
  path: string;
  destination: string;
  mode: 'new-folder' | 'merge';
  conflict: 'rename' | 'skip' | 'error';
  deleteArchive?: boolean;
}

export interface WorkspaceArchiveExtractResult {
  success: true;
  destination: string;
  destinationEntry: WorkspaceEntry;
  filesCreated: number;
  directoriesCreated: number;
  bytesExtracted?: number;
  archiveDeleted?: boolean;
  bytesWritten?: number;
  conflictsRenamed?: number;
  conflictsSkipped?: number;
  deletedArchive?: boolean;
}

export interface WorkspaceAPI {
  getRoot(): Promise<WorkspaceRootInfo>;
  list(path?: string): Promise<WorkspaceListResult>;
  tree(path?: string, depth?: number): Promise<WorkspaceListResult>;
  entry(path: string): Promise<WorkspaceEntry>;
  createFolder(path: string): Promise<WorkspaceMutationResult>;
  createFile(path: string, content?: string): Promise<WorkspaceMutationResult>;
  move(from: string, to: string): Promise<WorkspaceMutationResult>;
  deleteEntry(path: string, options?: { permanent?: boolean }): Promise<WorkspaceDeleteResult>;
  upload(path: string, files: WorkspaceUploadFile[]): Promise<WorkspaceUploadResult>;
  download(path: string): Promise<void>;
  previewArchive(path: string): Promise<WorkspaceArchivePreview>;
  extractArchive(request: WorkspaceArchiveExtractRequest): Promise<WorkspaceArchiveExtractResult>;
  openProject(path: string): Promise<WorkspaceProjectOpenResult>;
  gitStatus(path: string, options?: { mode?: 'light' }): Promise<WorkspaceGitStatus>;
  gitFetch(path: string, options?: { remote?: string; branch?: string }): Promise<{ success: boolean }>;
  gitClone(path: string, options: WorkspaceGitCloneOptions): Promise<WorkspaceGitCloneResult>;
  gitPull(path: string, options?: { remote?: string; branch?: string }): Promise<GitPullResult>;
  gitPush(path: string, options?: { remote?: string; branch?: string; options?: string[] | Record<string, unknown> }): Promise<GitPushResult>;
  gitCheckout(path: string, branch: string): Promise<{ success: boolean; branch: string }>;
  gitCommit(path: string, message: string, options?: CreateGitCommitOptions): Promise<GitCommitResult>;
  gitLog(path: string, options?: GitLogOptions): Promise<GitLogResponse>;
  gitRemotes(path: string): Promise<GitRemote[]>;
}
