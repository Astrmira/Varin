import type { DraftStarterRef, FileEditorSettingsPatch } from '../ui-dto.js';
import type { TerminalShell } from './terminal.js';
import type { ProjectEntry, WorkspaceLocation } from './workspace.js';

export interface SettingsPayload {
  workspaceLocations?: WorkspaceLocation[];
  defaultWorkspaceLocationId?: string | null;
  themeLibrary?: import('../theme-library.js').ThemeLibrary;
  themeId?: string;
  useSystemTheme?: boolean;
  themeVariant?: 'light' | 'dark';
  lightThemeId?: string;
  darkThemeId?: string;
  lastDirectory?: string;
  homeDirectory?: string;
  projects?: ProjectEntry[];
  activeProjectId?: string | null;
  securityScopedBookmarks?: string[];
  pinnedDirectories?: string[];
  showReasoningTraces?: boolean;
  /** Initially collapse thinking to a one-line preview. Manual expansion is always available. */
  collapsibleThinkingBlocks?: boolean;
  showDeletionDialog?: boolean;
  nativeNotificationsEnabled?: boolean;
  notificationMode?: 'always' | 'hidden-only';
  autoDeleteEnabled?: boolean;
  autoSaveEnabled?: boolean;
  autoDeleteAfterDays?: number;
  sessionRetentionAction?: 'archive' | 'delete';
  recoveryPreference?: 'conversation' | 'both' | 'ask';
  followUpBehavior?: 'steer' | 'queue';
  botFollowUpBehavior?: 'steer' | 'queue';
  botTaskInactivityMinutes?: number;
  gitmojiEnabled?: boolean;
  inputSpellcheckEnabled?: boolean;
  showToolFileIcons?: boolean;
  codeBlockLineWrap?: boolean;
  showTurnChangedFiles?: boolean;
  collapseCompletedWork?: boolean;
  showExpandedBashTools?: boolean;
  showExpandedEditTools?: boolean;
  chatContentWidth?: number;
  chatRenderMode?: 'sorted' | 'live' | 'dialogue';
  motionPreference?: 'full' | 'reduced' | 'off';
  messageStreamTransport?: 'auto' | 'ws' | 'sse';
  activityRenderMode?: 'collapsed' | 'summary';
  mermaidRenderingMode?: 'svg' | 'ascii';
  fontSize?: number;
  terminalFontSize?: number;
  terminalShell?: TerminalShell;
  terminalLoginShells?: TerminalShell[];
  editorFontSize?: number;
  fileEditorSettings?: FileEditorSettingsPatch;
  uiFont?: string;
  monoFont?: string;
  padding?: number;
  cornerRadius?: number;
  inputBarOffset?: number;
  shortcutOverrides?: Record<string, string>;
  diffLayoutPreference?: 'dynamic' | 'inline' | 'side-by-side';
  gitChangesViewMode?: 'flat' | 'tree';
  directoryShowHidden?: boolean;
  filesViewShowGitignored?: boolean;
  openInAppId?: string;
  gitProviderId?: string;
  gitModelId?: string;
  pwaAppName?: string;
  pwaOrientation?: 'system' | 'portrait' | 'landscape';
  mobileKeyboardMode?: 'native' | 'resize-content';
  draftStarters?: DraftStarterRef[];
  draftStartersVisible?: boolean;

  [key: string]: unknown;
}

export interface SettingsLoadResult {
  settings: SettingsPayload;
  source: 'desktop' | 'web';
}

export type WorkspaceLocationChange =
  | { kind: 'add'; location: WorkspaceLocation }
  | { kind: 'remove'; id: string }
  | { kind: 'set-default'; id: string | null; expectedId: string | null };

export interface WorkspaceLocationChangeResult {
  settings: SettingsPayload;
  conflict?: 'duplicate' | 'stale';
}

export interface SettingsAPI {
  load(signal?: AbortSignal): Promise<SettingsLoadResult>;
  save(changes: Partial<SettingsPayload>): Promise<SettingsPayload>;
  changeWorkspaceLocation(change: WorkspaceLocationChange, signal?: AbortSignal): Promise<WorkspaceLocationChangeResult>;
}

export interface DirectoryPermissionRequest {
  path: string;
}

interface DirectoryPermissionResult {
  success: boolean;
  path?: string;
  error?: string;
}

export interface StartAccessingResult {
  success: boolean;
  error?: string;
}

export interface PermissionsAPI {
  requestDirectoryAccess(request: DirectoryPermissionRequest): Promise<DirectoryPermissionResult>;
  startAccessingDirectory(path: string): Promise<StartAccessingResult>;
  stopAccessingDirectory(path: string): Promise<StartAccessingResult>;
}

export interface NotificationPayload {
  title?: string;
  body?: string;

  tag?: string;
  externalConversationId?: string;
  data?: { url?: string };
  kind?: string;
  sessionId?: string;
  directory?: string;
  requireHidden?: boolean;
}

export interface NotificationsAPI {
  notifyAgentCompletion(payload?: NotificationPayload): Promise<boolean>;
  canNotify?: () => boolean | Promise<boolean>;
}

export interface DiagnosticsAPI {
  downloadLogs(): Promise<{ fileName: string; content: string }>;
}

export interface ToolsAPI {

  getAvailableTools(): Promise<string[]>;
}
