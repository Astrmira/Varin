import type { VarinExtensionServiceProvision } from '@varin/extension-contract';

export const SETTINGS_CAPABILITY = 'settings';
const scope = { type: 'string', enum: ['global', 'project'] };
const patch = { type: 'object', additionalProperties: false, required: ['id'], properties: {
  id: { type: 'string', minLength: 1 }, scope,
  set: { type: 'object' }, reset: { type: 'array', items: { type: 'string' } }, expectedRevision: { type: 'string' },
} };
export const SETTINGS_TOOL_DECLARATIONS: readonly VarinExtensionServiceProvision[] = [
  { id: 'varin.settings.search', version: 2, tool: { name: 'settings_search', operation: 'read', completion: 'result',
    description: 'Find settings by keyword, category or id. Results are short candidates; next continues the list. An exact id or detail:\'full\' returns the fields and how each can be changed. settings_read reads one setting\'s current values.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      query: { type: 'string' }, category: { type: 'string' }, owner: { type: 'string', enum: ['app', 'agent-settings', 'client', 'action'] },
      id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 },
      detail: { enum: ['summary', 'full'] },
    } }, outputSchema: { type: 'object' } } },
  { id: 'varin.settings.read', version: 2, tool: { name: 'settings_read', operation: 'read', completion: 'result',
    description: 'Read a setting: its saved value at each level, the value that will take effect, when a change takes effect, and a settings ref to pass to settings_update. Values describe what the next use will get, not what a running task already uses. Global settings need no project; project settings are available in a trusted project; client settings belong to the app the user is viewing this conversation in.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: {
      id: { type: 'string', minLength: 1 }, scope: { type: 'string', enum: ['global', 'project', 'effective'] }, detail: { type: 'boolean' },
    } }, outputSchema: { type: 'object' } } },
  { id: 'varin.settings.update', version: 2, tool: { name: 'settings_update', operation: 'effect', completion: 'result',
    description: 'Change or reset setting fields. Pass the settings ref from settings_read as id: it carries the scope and the version you read, so a change made in the meantime is reported instead of overwritten. Settings that keep only the latest write have no version and take no expectedRevision; settings_read shows which. Items in one call are applied one by one, each with its own result, without rollback across them. A JSON field replaces the declared path unless the setting defines a patch action. Device settings complete when the user\'s app confirms them. Use settings_action for action entries.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ...patch.properties, items: { type: 'array', minItems: 1, items: patch } },
      oneOf: [
        { not: { required: ['items'] }, anyOf: [{ required: ['id', 'set'] }, { required: ['id', 'reset'] }] },
        { required: ['items'], not: { anyOf: ['scope', 'set', 'reset', 'expectedRevision'].map(key => ({ required: [key] })) } },
      ] }, outputSchema: { type: 'object' } } },
  { id: 'varin.settings.action', version: 2, tool: { name: 'settings_action', operation: 'effect', completion: 'result',
    description: 'Run an action listed by settings_search or settings_read, using the input schema they return. self.bot-profile changes only the current Bot; self.conversation-model sets this conversation\'s model without changing defaults. An action that takes time returns an operationId; pass it to status, cancel or reply. Sign-in prompts go to the user, and the action completes when the account side confirms.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'verb'], properties: {
      id: { type: 'string', minLength: 1 }, verb: { type: 'string', minLength: 1 }, args: { type: 'object' }, operationId: { type: 'string', minLength: 1 },
    } }, outputSchema: { type: 'object' } } },
];
