import { join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import type { VarinMcpListing } from '@varin/extension-contract';
import type { McpStoredCredential } from './auth.js';
import type { McpAuthority, McpAuthorityScope } from './authority.js';
import { ConfigTextFileEditor } from './config-text-file-editor.js';
import { validateMcpDocument, validateMcpServerConfig, type LoadedMcpConfig, type McpHttpServerConfig } from './configuration.js';
import { ModelConfigurationError, object } from '../models/configuration.js';
const error = (code: string, message: string, status = 400) => new ModelConfigurationError(code, message, status);
const control = (character: string) => character < ' ' || character.charCodeAt(0) === 127;

async function globalDocument(scope: McpAuthorityScope) {
  const file = new ConfigTextFileEditor(join(scope.agentDir, 'mcp.json'), 'jsonc');
  const current = await file.read(), errors: ParseError[] = [];
  const raw: unknown = parse(current.content, errors, { allowTrailingComma: true });
  if (errors.length || validateMcpDocument(raw) || !object(raw))
    throw error('mcp-config-invalid', 'Repair the Host’s MCP configuration before changing an official connection.');
  return { file, current, servers: object(raw.mcpServers) ? raw.mcpServers : {} };
}

function keyCredential(input: unknown, header: string, prefix = ''): McpStoredCredential {
  const key = typeof input === 'string' ? input.trim() : '';
  if (!key || Array.from(key).some(character => character === ' ' || control(character)))
    throw error('mcp-key-invalid', 'Enter a valid API key or access token.');
  const value = prefix + key;
  try { new Headers({ [header]: value }); }
  catch { throw error('mcp-key-invalid', 'Enter a valid API key or access token.'); }
  return { kind: 'key', header, value };
}

function installDefinition(preset: VarinMcpListing, input: Record<string, unknown>) {
  const config: McpHttpServerConfig = { type: 'http', url: preset.url, description: preset.description.en, officialPreset: preset.id,
    ...(preset.headers ? { headers: preset.headers } : {}) };
  let secret: McpStoredCredential | undefined;
  if (preset.auth.kind === 'key') {
    secret = keyCredential(input.key, preset.auth.header, preset.auth.prefix);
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

function installedPreset(raw: unknown, name: string) {
  const config = validateMcpServerConfig(name, raw);
  return typeof config !== 'string' && 'url' in config && config.officialPreset ? config : undefined;
}

const edit = (text: string, name: string, value: McpHttpServerConfig | undefined) =>
  applyEdits(text, modify(text, ['mcpServers', name], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));

export function createOfficialMcpInstaller(authority: McpAuthority) {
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
  const saveCredential = async (scope: McpAuthorityScope, name: string, config: McpHttpServerConfig,
    document: Awaited<ReturnType<typeof globalDocument>>, secret?: McpStoredCredential, prefix?: string) => {
    const previous = config.credential?.reference;
    let reference: string | undefined;
    try {
      if (secret) {
        reference = await authority.storeCredential(scope, name, config.url, secret);
        config.credential = secret.kind === 'key' ? { reference, kind: 'key', header: secret.header, ...(prefix ? { prefix } : {}) }
          : { reference, kind: 'oauth-client' };
      }
      await document.file.update(edit(document.current.content, name, config), document.current.revision);
    } catch (failure) {
      if (reference) await authority.removeStoredCredential(scope, reference).catch(() => {});
      throw failure;
    }
    if (previous) await authority.removeStoredCredential(scope, previous);
  };
  return {
    install(scope: McpAuthorityScope, loaded: () => LoadedMcpConfig, preset: VarinMcpListing, input: Record<string, unknown>) { return mutate(scope, async () => {
      const document = await globalDocument(scope);
      const name = (typeof input.name === 'string' ? input.name.trim() : '') || preset.id;
      if (['__proto__', 'constructor', 'prototype'].includes(name) || Array.from(name).some(control))
        throw error('mcp-name-invalid', 'Enter a valid connection name.');
      if (Object.hasOwn(document.servers, name) || loaded().servers.some(server => server.name === name && server.source !== join(scope.agentDir, 'mcp.json')))
        throw error('mcp-name-in-use', 'That connection name is already in use. Choose a different name or open the existing connection.', 409);
      const { config, secret } = installDefinition(preset, input);
      await saveCredential(scope, name, config, document, secret, preset.auth.kind === 'key' ? preset.auth.prefix : undefined);
      return { name };
    }); },
    replaceKey(scope: McpAuthorityScope, input: Record<string, unknown>) { return mutate(scope, async () => {
      const name = input.name;
      if (typeof name !== 'string') throw error('invalid-params', 'Select an MCP connection.');
      const document = await globalDocument(scope);
      const config = Object.hasOwn(document.servers, name) ? installedPreset(document.servers[name], name) : undefined;
      const credential = config?.credential;
      if (!config || credential?.kind !== 'key' || !credential.header)
        throw error('mcp-key-unavailable', 'Choose an installed connection that uses an API key.');
      await saveCredential(scope, name, config, document, keyCredential(input.key, credential.header, credential.prefix), credential.prefix);
    }); },
    remove(scope: McpAuthorityScope, input: Record<string, unknown>) { return mutate(scope, async () => {
      if (typeof input.name !== 'string') throw error('invalid-params', 'Select an official MCP connection.');
      const { file, current, servers } = await globalDocument(scope);
      const config = Object.hasOwn(servers, input.name) ? installedPreset(servers[input.name], input.name) : undefined;
      if (!config) throw error('mcp-official-connection-unavailable', 'The MCP connection is no longer configured.');
      await file.update(edit(current.content, input.name, undefined), current.revision);
      if (config.credential) await authority.removeStoredCredential(scope, config.credential.reference);
      if (config.credential?.kind !== 'key') await authority.removeOAuthGrant(scope, input.name, config.url);
    }); },
  };
}
