import { createScheduledTasksHttpAPI, createWorkspaceHttpAPI, getRuntimeDocumentsHttpClient, getRuntimeGitHttpClient } from '@varin/application-client';
import { createConversationOrganizationHttpAPI, createAgentProfilesHttpAPI, createThreadsHttpAPI, createBotsHttpAPI } from '@varin/application-client';
import type { RuntimeAPIs } from '@varin/application-client';
import {
  createRuntimeUrlResolver,
  getRuntimeUrlResolver,
  setRuntimeUrlResolver,
  type RuntimeUrlResolver,
} from '@varin/application-client';
import { useDirectoryStore } from '@varin/ui/stores/useDirectoryStore';
import { createWebTerminalAPI } from './terminal';
import { createWebFilesAPI } from './files';
import { createSettingsHttpClient } from '@varin/application-client';
import { createWebPermissionsAPI } from './permissions';
import { createWebNotificationsAPI } from './notifications';
import { createWebToolsAPI } from './tools';
import { createWebPushAPI } from './push';
import { createWebGitHubAPI } from './github';
import { createWebMobileAPI } from './mobile';
import { createWebSmartSearchAPI } from './smart-search';
import { createWebClientAuthAPI } from './clientAuth';
import { createWebExtensionsAPI } from './extensions';
import { createWebWorkspaceSearchAPI } from './workspace-search';
import { createWebLanguageServicesAPI } from './language';
import { createWebLanguageSupportAPI } from './language-support';
import { createWebWorkspaceTasksAPI } from './tasks';
import { createWebWorkspaceDebugAPI } from './debug';
import { createWebWorkspaceTestAPI } from './tests';

export interface WebAPIsOptions {
  urls?: RuntimeUrlResolver;
}

const createActiveRuntimeUrlResolver = (): RuntimeUrlResolver => ({
  api: (...args) => getRuntimeUrlResolver().api(...args),
  authenticatedAsset: (...args) => getRuntimeUrlResolver().authenticatedAsset(...args),
  auth: (...args) => getRuntimeUrlResolver().auth(...args),
  health: (...args) => getRuntimeUrlResolver().health(...args),
  rawFile: (...args) => getRuntimeUrlResolver().rawFile(...args),
  sse: (...args) => getRuntimeUrlResolver().sse(...args),
  websocket: (...args) => getRuntimeUrlResolver().websocket(...args),
});

export const createWebAPIs = (options: WebAPIsOptions = {}): RuntimeAPIs => {
  const urls = options.urls ?? createRuntimeUrlResolver();
  setRuntimeUrlResolver(urls);
  const activeUrls = createActiveRuntimeUrlResolver();

  return {
    runtime: { platform: 'web', isDesktop: false, label: 'web' },
    threads: createThreadsHttpAPI(),
    conversationOrganization: createConversationOrganizationHttpAPI(),
    bots: createBotsHttpAPI(),
    agentProfiles: createAgentProfilesHttpAPI(),
    schedules: createScheduledTasksHttpAPI(),
    terminal: createWebTerminalAPI(),
    git: getRuntimeGitHttpClient(),
    workspace: createWorkspaceHttpAPI(),
    files: createWebFilesAPI({ urls: activeUrls, getDirectory: () => useDirectoryStore.getState().currentDirectory }),
    get documents() { return getRuntimeDocumentsHttpClient(); },
    workspaceSearch: createWebWorkspaceSearchAPI(),
    language: createWebLanguageServicesAPI(),
    languageSupport: createWebLanguageSupportAPI(),
    tasks: createWebWorkspaceTasksAPI(),
    debug: createWebWorkspaceDebugAPI(),
    tests: createWebWorkspaceTestAPI(),
    settings: createSettingsHttpClient(),
    permissions: createWebPermissionsAPI(),
    notifications: createWebNotificationsAPI(),
    github: createWebGitHubAPI({ urls: activeUrls }),
    push: createWebPushAPI(),
    clientAuth: createWebClientAuthAPI(),
    mobile: createWebMobileAPI(),
    smartSearch: createWebSmartSearchAPI(),
    extensions: createWebExtensionsAPI(),
    tools: createWebToolsAPI(),
  };
};
