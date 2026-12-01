import type { ClientAuthAPI, MobileAPI, PushAPI } from './contracts/client-auth.js';
import type { WorkspaceDebugAPI, WorkspaceTasksAPI, WorkspaceTestAPI } from './contracts/development.js';
import type { DocumentsAPI, WorkspaceSearchAPI } from './contracts/documents.js';
import type { ExtensionsAPI } from './contracts/extensions.js';
import type { GitAPI } from './contracts/git.js';
import type { GitHubAPI } from './contracts/github.js';
import type { LanguageServicesAPI, LanguageSupportAPI } from './contracts/language.js';
import type {
  DiagnosticsAPI,
  NotificationsAPI,
  PermissionsAPI,
  SettingsAPI,
  ToolsAPI,
} from './contracts/settings.js';
import type { SmartSearchAPI } from './contracts/smart-search.js';
import type { RuntimeDescriptor } from './contracts/surface.js';
import type { TerminalAPI } from './contracts/terminal.js';
import type { FilesAPI, WorkspaceAPI } from './contracts/workspace.js';
import type { WorktreeMetadata } from './ui-dto.js';

export interface RuntimeAPIs {
  conversationOrganization?: import('./conversation-organization.js').ConversationOrganizationAPI;
  bots?: import('./bots.js').BotsAPI;
  agentProfiles?: import("./agent-profiles.js").AgentProfilesAPI;
  schedules?: import("./schedules.js").ScheduledTasksAPI;
  threads?: import("./threads.js").ThreadsAPI;
  runtime: RuntimeDescriptor;
  terminal: TerminalAPI;
  git: GitAPI;
  workspace?: WorkspaceAPI;
  files: FilesAPI;
  documents: DocumentsAPI;
  workspaceSearch: WorkspaceSearchAPI;
  language: LanguageServicesAPI;
  languageSupport: LanguageSupportAPI;
  tasks: WorkspaceTasksAPI;
  debug: WorkspaceDebugAPI;
  tests: WorkspaceTestAPI;
  settings: SettingsAPI;
  permissions: PermissionsAPI;
  notifications: NotificationsAPI;
  github?: GitHubAPI;
  push?: PushAPI;
  mobile?: MobileAPI;
  diagnostics?: DiagnosticsAPI;
  clientAuth?: ClientAuthAPI;
  smartSearch?: SmartSearchAPI;
  extensions: ExtensionsAPI;
  tools: ToolsAPI;
  worktrees?: WorktreeMetadata[];
}

export type RuntimeAPISelector<TValue> = (apis: RuntimeAPIs) => TValue;

export type * from './contracts/surface.js';
export type * from './contracts/terminal.js';
export type * from './contracts/git.js';
export type * from './contracts/workspace.js';
export type * from './contracts/settings.js';
export type * from './contracts/client-auth.js';
export type * from './contracts/github.js';
export type * from './contracts/smart-search.js';
export type * from './contracts/extensions.js';
export type * from './contracts/documents.js';
export type * from './contracts/language.js';
export type * from './contracts/development.js';
export type * from './contracts/skills.js';
