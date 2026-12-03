import { join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import type { McpOfficialPreset } from '@varin/application-client';
import type { McpStoredCredential } from './auth.js';
import type { McpAuthority, McpAuthorityScope } from './authority.js';
import { ConfigTextFileEditor } from './config-text-file-editor.js';
import { validateMcpDocument, validateMcpServerConfig, type LoadedMcpConfig, type McpHttpServerConfig } from './configuration.js';
import { ModelConfigurationError, object } from '../models/configuration.js';
import bundledCatalog from './official-catalog.json' with { type: 'json' };

export type OfficialMcpDefinition = Omit<McpOfficialPreset, 'auth' | 'existing' | 'optionalWrite'> & {
  url: string;
  headers?: Record<string, string>;
  auth: { kind: 'key'; header: string; prefix?: string } | { kind: 'oauth' } | { kind: 'client-oauth'; read: string[]; write?: string[] };
};

export const officialMcpCatalog: readonly OfficialMcpDefinition[] = bundledCatalog as OfficialMcpDefinition[];
const configuredUrl = (url: string) => new URL(url).href.replace(/\/$/, '');
const error = (code: string, message: string, status = 400) => new ModelConfigurationError(code, message, status);
const control = (character: string) => character < ' ' || character.charCodeAt(0) === 127;

export function describeOfficialMcp(definitions: readonly OfficialMcpDefinition[], loaded: LoadedMcpConfig): McpOfficialPreset[] {
  const byUrl = new Map<string, string[]>();
  for (const { name, config } of loaded.servers) {
    if (!('url' in config)) continue;
    const url = configuredUrl(config.url);
    const names = byUrl.get(url);
    if (names) names.push(name);
    else byUrl.set(url, [name]);
  }
  return definitions.map(({ id, name, description, docs, group, auth, url }) => ({
    id, name, description, docs, ...(group ? { group } : {}), auth: auth.kind,
    ...(auth.kind === 'client-oauth' && auth.write?.length ? { optionalWrite: true } : {}),
    existing: byUrl.get(configuredUrl(url)) ?? [],
  }));
}

async function globalDocument(scope: McpAuthorityScope) {
  const file = new ConfigTextFileEditor(join(scope.agentDir, 'mcp.json'), 'jsonc');
  const current = await file.read(), errors: ParseError[] = [];
  const raw: unknown = parse(current.content, errors, { allowTrailingComma: true });
  if (errors.length || validateMcpDocument(raw) || !object(raw))
    throw error('mcp-config-invalid', 'Repair the Host’s MCP configuration before changing an official connection.');
  return { file, current, servers: object(raw.mcpServers) ? raw.mcpServers : {} };
}

function installDefinition(preset: OfficialMcpDefinition, input: Record<string, unknown>) {
  const config: McpHttpServerConfig = { type: 'http', url: preset.url, description: preset.description.en, officialPreset: preset.id,
    ...(preset.headers ? { headers: preset.headers } : {}) };
  let secret: McpStoredCredential | undefined;
  if (preset.auth.kind === 'key') {
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key || Array.from(key).some(character => character === ' ' || control(character)))
      throw error('mcp-key-invalid', 'Enter a valid API key or access token.');
    const value = (preset.auth.prefix ?? '') + key;
    try { new Headers({ [preset.auth.header]: value }); }
    catch { throw error('mcp-key-invalid', 'Enter a valid API key or access token.'); }
    secret = { kind: 'key', header: preset.auth.header, value };
  }
  if (preset.auth.kind === 'client-oauth') {
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
    if (!clientId) throw error('mcp-client-required', 'Enter the OAuth client ID configured for this provider.');
    const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
    config.oauth = { clientId, scope: [...preset.auth.read, ...(input.write === true ? preset.auth.write ?? [] : [])].join(' ') };
    if (clientSecret) secret = { kind: 'oauth-client', value: clientSecret };
  }
  return { config, secret };
}

const matchingPreset = (config: McpHttpServerConfig, definitions: readonly OfficialMcpDefinition[]) =>
  definitions.find(entry => entry.id === config.officialPreset && entry.url === config.url);

function suppliedOfficial(raw: unknown, name: string, definitions: readonly OfficialMcpDefinition[]) {
  const config = validateMcpServerConfig(name, raw);
  if (typeof config === 'string' || !('url' in config)) return undefined;
  const preset = matchingPreset(config, definitions);
  return preset ? { preset, config } : undefined;
}

const edit = (text: string, name: string, value: McpHttpServerConfig | undefined) =>
  applyEdits(text, modify(text, ['mcpServers', name], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));

export function createOfficialMcpInstaller(authority: McpAuthority, definitions: readonly OfficialMcpDefinition[]) {
  const mutations = new Map<string, Promise<void>>();
  const mutate = <T>(scope: McpAuthorityScope, action: () => Promise<T>) => {
    const directory = scope.agentDir;
    const change = (mutations.get(directory) ?? Promise.resolve()).then(action);
    // A connection name must not be reused until the previous account's removal has finished.
    const done = change.then(() => {}, () => {});
    mutations.set(directory, done);
    void done.then(() => { if (mutations.get(directory) === done) mutations.delete(directory); });
    return change;
  };
  return {
    describe: (loaded: LoadedMcpConfig) => describeOfficialMcp(definitions, loaded),
    ownedPreset: (entry: LoadedMcpConfig['servers'][number], scope: McpAuthorityScope) =>
      entry.source === join(scope.agentDir, 'mcp.json') && 'url' in entry.config ? matchingPreset(entry.config, definitions)?.id : undefined,
    install(scope: McpAuthorityScope, loaded: () => LoadedMcpConfig, input: Record<string, unknown>) { return mutate(scope, async () => {
      const preset = definitions.find(entry => entry.id === input.preset);
      if (!preset) throw error('mcp-preset-unavailable', 'Choose an available official MCP integration.');
      const { file, current, servers } = await globalDocument(scope);
      const replacement = typeof input.replaceKeyFor === 'string' ? input.replaceKeyFor : undefined;
      const name = replacement ?? ((typeof input.name === 'string' ? input.name.trim() : '') || preset.id);
      if (['__proto__', 'constructor', 'prototype'].includes(name) || Array.from(name).some(control))
        throw error('mcp-name-invalid', 'Enter a valid connection name.');
      const previous = Object.hasOwn(servers, name) ? suppliedOfficial(servers[name], name, definitions) : undefined;
      if (replacement) {
        if (preset.auth.kind !== 'key' || previous?.preset.id !== preset.id)
          throw error('mcp-official-connection-unavailable', 'Choose an installed connection that uses an API key.');
      } else if (Object.hasOwn(servers, name) || loaded().servers.some(server => server.name === name && server.source !== join(scope.agentDir, 'mcp.json'))) {
        throw error('mcp-name-in-use', 'That connection name is already in use. Choose a different name or open the existing connection.', 409);
      }
      const setup = installDefinition(preset, input);
      const config = replacement && previous ? { ...previous.config } : setup.config;
      const previousReference = config.credential?.reference;
      let reference: string | undefined;
      try {
        if (setup.secret) {
          reference = await authority.storeCredential(scope, name, config.url, setup.secret);
          config.credential = { reference, kind: setup.secret.kind };
        }
        await file.update(edit(current.content, name, config), current.revision);
      } catch (failure) {
        if (reference) await authority.removeStoredCredential(scope, reference).catch(() => {});
        throw failure;
      }
      if (previousReference) await authority.removeStoredCredential(scope, previousReference);
      return { name };
    }); },
    remove(scope: McpAuthorityScope, input: Record<string, unknown>) { return mutate(scope, async () => {
      if (typeof input.name !== 'string') throw error('invalid-params', 'Select an official MCP connection.');
      const { file, current, servers } = await globalDocument(scope);
      const selected = Object.hasOwn(servers, input.name) ? suppliedOfficial(servers[input.name], input.name, definitions) : undefined;
      if (!selected) throw error('mcp-official-connection-unavailable', 'The official MCP connection is no longer configured.');
      const { config, preset } = selected;
      await file.update(edit(current.content, input.name, undefined), current.revision);
      if (config.credential) await authority.removeStoredCredential(scope, config.credential.reference);
      if (preset.auth.kind !== 'key') await authority.removeOAuthGrant(scope, input.name, config.url);
    }); },
  };
}
