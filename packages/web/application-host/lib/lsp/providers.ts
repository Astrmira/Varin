export interface LanguageOwner {
  entrypointId: string;
  extensionId: string;
  generation: number;
}

export interface LanguageProvider {
  args: string[];
  command: string;
  env?: NodeJS.ProcessEnv;
  initializationOptions?: Record<string, unknown>;
  languageIds: string[];
  ownerKey: string;
  ownerScopeKey: string;
  providerId: string;
  source: 'builtin' | 'extension' | 'host' | 'workspace';
  workspaceId?: string;
}

export interface LanguageProviderDescriptor extends Record<string, unknown> {
  args?: unknown;
  command?: unknown;
  env?: unknown;
  initializationOptions?: unknown;
  languageIds?: unknown;
  providerId?: unknown;
  source?: unknown;
  workspaceId?: unknown;
}

const ownerScopeKey = (owner?: LanguageOwner | null): string => owner
  ? `${owner.extensionId}\0${owner.entrypointId}`
  : 'varin.host';
export const exactOwnerKey = (owner?: LanguageOwner | null): string => owner
  ? `${ownerScopeKey(owner)}\0${owner.generation}`
  : 'varin.host\0host';

const priority = (provider: LanguageProvider): number =>
  (provider.workspaceId ? 2 : 0) + (provider.source === 'builtin' ? 0 : 1);

export class LanguageProviders {
  private readonly entries = new Map<string, LanguageProvider>();

  find(workspaceId: string, languageId: string): LanguageProvider | null {
    let selected: LanguageProvider | null = null;
    for (const provider of this.entries.values()) {
      if ((!provider.workspaceId || provider.workspaceId === workspaceId) && provider.languageIds.includes(languageId)
        && (!selected || priority(provider) > priority(selected))) selected = provider;
    }
    return selected;
  }

  get(id: string) { return this.entries.get(id); }
  has(provider: LanguageProvider): boolean { return this.entries.get(provider.providerId) === provider; }
  clear(): void { this.entries.clear(); }

  register(descriptor: LanguageProviderDescriptor, owner?: LanguageOwner) {
    const languageIds = Array.isArray(descriptor?.languageIds)
      ? descriptor.languageIds.filter((id) => typeof id === 'string' && id)
      : [];
    if (typeof descriptor?.providerId !== 'string' || !descriptor.providerId
      || typeof descriptor.command !== 'string' || !descriptor.command || languageIds.length === 0) {
      throw new Error('Language provider requires providerId, command, and languageIds');
    }
    const next: LanguageProvider = {
      providerId: descriptor.providerId,
      command: descriptor.command,
      args: Array.isArray(descriptor.args) ? descriptor.args.filter((value): value is string => typeof value === 'string') : [],
      languageIds,
      source: owner
        ? 'extension'
        : (descriptor.source === 'workspace' || descriptor.source === 'extension' || descriptor.source === 'builtin'
          ? descriptor.source
          : 'host'),
      ownerScopeKey: ownerScopeKey(owner),
      ownerKey: exactOwnerKey(owner),
    };
    if (typeof descriptor.workspaceId === 'string' && descriptor.workspaceId) {
      next.workspaceId = descriptor.workspaceId;
    }
    if (descriptor.env && typeof descriptor.env === 'object') next.env = descriptor.env as NodeJS.ProcessEnv;
    if (descriptor.initializationOptions && typeof descriptor.initializationOptions === 'object' && !Array.isArray(descriptor.initializationOptions)) {
      next.initializationOptions = structuredClone(descriptor.initializationOptions) as Record<string, unknown>;
    }
    const existing = this.get(next.providerId);
    if (existing && existing.ownerScopeKey !== next.ownerScopeKey) {
      throw new Error(`Language provider ID is already owned: ${next.providerId}`);
    }
    this.entries.set(next.providerId, next);
    return { next, existing };
  }

  unregister(id: unknown, owner?: LanguageOwner): LanguageProvider | undefined {
    const existing = typeof id === 'string' ? this.get(id) : undefined;
    if (!existing || existing.ownerKey !== exactOwnerKey(owner)) return undefined;
    this.entries.delete(existing.providerId);
    return existing;
  }
}
