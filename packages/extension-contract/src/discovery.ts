import { parseGithubReleaseSource, parseNpmReleaseSource } from "./releases.js";
import type { VarinExtensionPackageSource } from "./types.js";

export const VARIN_EXTENSION_DISCOVERY_SCHEMA_VERSION = 1 as const;

export interface VarinExtensionDiscoveryEntry {
  author?: string;
  categories?: string[];
  repository?: string;
  description?: string;
  displayName?: string;
  homepage?: string;
  icon?: string;
  id: string;
  keywords?: string[];
  source: VarinExtensionPackageSource;
}

export interface VarinExtensionDiscoveryDocument {
  contentVersion?: string;
  entries: VarinExtensionDiscoveryEntry[];
  mcp?: VarinMcpListing[];
  schemaVersion: typeof VARIN_EXTENSION_DISCOVERY_SCHEMA_VERSION;
}

export interface VarinMcpListing {
  id: string;
  name: string;
  description: { en: string; zh: string };
  docs: string;
  url: string;
  group?: string;
  groupName?: string;
  plugin?: string;
  headers?: Record<string, string>;
  auth: { kind: 'key'; header: string; prefix?: string } | { kind: 'oauth' } | { kind: 'client-oauth'; read: string[]; write?: string[] };
}

const ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const SOURCE_KINDS = new Set<VarinExtensionPackageSource["kind"]>(["builtin", "git", "local", "npm", "github-release", "release-archive"]);

const record = (value: unknown): Record<string, unknown> | null => (
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
);

const text = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
};

const optionalText = (value: unknown, label: string): string | undefined => (
  value === undefined ? undefined : text(value, label)
);

function httpsUrl(value: unknown, label: string): string {
  const url = new URL(text(value, label));
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error(`${label} must be a public HTTPS URL`);
  return url.href;
}

function listingId(value: unknown, label: string): string {
  const id = text(value, label);
  if (!ID_PATTERN.test(id)) throw new Error(`${label} is invalid`);
  return id;
}

function scopes(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(scope => typeof scope !== 'string' || !/^\S+$/.test(scope))) throw new Error('Invalid MCP OAuth scopes');
  return value;
}

function mcpListing(value: unknown): VarinMcpListing {
  const raw = record(value);
  const description = record(raw?.description);
  const auth = record(raw?.auth);
  if (!raw || !description || !auth) throw new Error('Invalid MCP listing');
  let authentication: VarinMcpListing['auth'];
  switch (auth.kind) {
    case 'oauth': authentication = { kind: 'oauth' }; break;
    case 'client-oauth': authentication = { kind: 'client-oauth', read: scopes(auth.read), ...(auth.write !== undefined ? { write: scopes(auth.write) } : {}) }; break;
    case 'key': {
      const header = text(auth.header, 'MCP key header');
      const prefix = auth.prefix;
      if (prefix !== undefined && (typeof prefix !== 'string' || /[^\x20-\x7e]/.test(prefix))) throw new Error('Invalid MCP key prefix');
      new Headers({ [header]: `${prefix ?? ''}key` });
      authentication = { kind: 'key', header, ...(prefix !== undefined ? { prefix } : {}) };
      break;
    }
    default: throw new Error('Unsupported MCP authentication');
  }
  const headers = record(raw.headers);
  if (raw.headers !== undefined && (!headers || Object.entries(headers).some(([name, value]) => typeof value !== 'string' || value.includes('${')
    || /^(authorization|proxy-authorization|cookie)$/i.test(name)))) throw new Error('Invalid MCP listing headers');
  if (headers) new Headers(headers as Record<string, string>);
  return { id: listingId(raw.id, 'MCP listing ID'), name: text(raw.name, 'MCP name'),
    description: { en: text(description.en, 'MCP description'), zh: text(description.zh, 'MCP description') },
    docs: httpsUrl(raw.docs, 'MCP documentation'), url: httpsUrl(raw.url, 'MCP endpoint'), auth: authentication,
    ...(raw.group === undefined ? {} : { group: listingId(raw.group, 'MCP group'), groupName: text(raw.groupName, 'MCP group name') }),
    ...(raw.plugin === undefined ? {} : { plugin: listingId(raw.plugin, 'MCP plugin ID') }),
    ...(headers ? { headers: headers as Record<string, string> } : {}) };
}

const parseSource = (value: unknown, label: string): VarinExtensionPackageSource => {
  const raw = record(value);
  if (!raw) throw new Error(`${label} must be an object`);
  const kind = text(raw.kind, `${label}.kind`) as VarinExtensionPackageSource["kind"];
  if (!SOURCE_KINDS.has(kind)) throw new Error(`${label}.kind is unsupported`);
  const specifier = text(raw.specifier, `${label}.specifier`);
  if (kind === 'github-release') parseGithubReleaseSource(specifier);
  if (kind === 'npm') parseNpmReleaseSource(specifier);
  return {
    display: text(raw.display, `${label}.display`),
    kind,
    specifier,
  };
};

export const parseVarinExtensionDiscoveryDocument = (
  value: unknown,
): VarinExtensionDiscoveryDocument => {
  const raw = record(value);
  if (!raw) throw new Error("Varin extension discovery document must be an object");
  if (raw.schemaVersion !== VARIN_EXTENSION_DISCOVERY_SCHEMA_VERSION) {
    throw new Error("Varin extension discovery schemaVersion is unsupported");
  }
  if (!Array.isArray(raw.entries)) throw new Error("Varin extension discovery entries must be an array");
  const entries = raw.entries.map<VarinExtensionDiscoveryEntry>((value, index) => {
    const entry = record(value);
    if (!entry) throw new Error(`entries[${index}] must be an object`);
    const id = text(entry.id, `entries[${index}].id`);
    if (!ID_PATTERN.test(id)) throw new Error(`entries[${index}].id is invalid`);
    let keywords: string[] | undefined;
    if (entry.keywords !== undefined) {
      if (!Array.isArray(entry.keywords)) throw new Error(`entries[${index}].keywords must be an array`);
      keywords = entry.keywords.map((item, keywordIndex) => text(item, `entries[${index}].keywords[${keywordIndex}]`));
      if (new Set(keywords).size !== keywords.length) throw new Error(`entries[${index}].keywords contains duplicates`);
    }
    const description = optionalText(entry.description, `entries[${index}].description`);
    const displayName = optionalText(entry.displayName, `entries[${index}].displayName`);
    const homepage = optionalText(entry.homepage, `entries[${index}].homepage`);
    const icon = optionalText(entry.icon, `entries[${index}].icon`);
    if (entry.categories !== undefined && !Array.isArray(entry.categories)) throw new Error('categories must be an array');
    const categories = (entry.categories as unknown[] | undefined)?.map(item => text(item, 'category'));
    if (categories && new Set(categories).size !== categories.length) throw new Error('categories contains duplicates');
    const repository = optionalText(entry.repository, 'repository');
    for (const link of [homepage, repository]) {
      if (link) { const url = new URL(link); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Discovery links must be public HTTP(S) URLs'); }
    }
    if (icon && (icon.startsWith('//') || icon.includes('\\'))) throw new Error('Invalid discovery icon path');
    if (icon?.includes(':')) { const url = new URL(icon); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid discovery icon URL'); }
    return {
      id,
      ...(entry.author ? { author: text(entry.author, "author") } : {}),
      ...(repository ? { repository } : {}),
      ...(categories ? { categories } : {}),
      source: parseSource(entry.source, `entries[${index}].source`),
      ...(description ? { description } : {}),
      ...(displayName ? { displayName } : {}),
      ...(homepage ? { homepage } : {}),
      ...(icon ? { icon } : {}),
      ...(keywords ? { keywords } : {}),
    };
  });
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error("Varin extension discovery entry IDs must be unique");
  }
  if (raw.mcp !== undefined && !Array.isArray(raw.mcp)) throw new Error('MCP listings must be an array');
  const mcp = (raw.mcp as unknown[] | undefined)?.map(mcpListing);
  if (mcp && new Set(mcp.map(entry => entry.id)).size !== mcp.length) throw new Error('MCP listing IDs must be unique');
  return { entries, ...(mcp ? { mcp } : {}), ...(raw.contentVersion !== undefined ? { contentVersion: text(raw.contentVersion, "contentVersion") } : {}), schemaVersion: VARIN_EXTENSION_DISCOVERY_SCHEMA_VERSION };
};
