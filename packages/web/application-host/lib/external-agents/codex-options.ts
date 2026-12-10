import {
  CODEX_PERMISSION_PROFILE_OPTION,
  CODEX_SERVICE_TIER_OPTION,
  type ExternalAgentCapabilities,
  type ExternalAgentConfigOption,
} from '@varin/application-client';
import { nativePages } from './native-sessions.js';
import { record, text, type HarnessTransport, type RecordValue } from './transport.js';

function serviceTierOption(model: RecordValue, current?: string): ExternalAgentConfigOption | undefined {
  if (!Array.isArray(model.serviceTiers)) return;
  const tiers = model.serviceTiers.map(record).flatMap(tier => text(tier.id) && tier.id !== 'default'
    ? [{ value: text(tier.id), name: text(tier.name) || text(tier.id) }] : []);
  if (!tiers.length) return;
  const fast = tiers.length === 1 && tiers[0]!.value === 'fast';
  return { id: CODEX_SERVICE_TIER_OPTION, name: fast ? tiers[0]!.name : 'Service tier', category: 'model_config',
    type: fast ? 'boolean' : 'select', ...(current !== undefined ? { currentValue: fast ? current === 'fast' : current } : {}),
    options: [{ value: 'default', name: 'Standard' }, ...tiers] };
}

async function readCatalog(peer: HarnessTransport, method: 'model/list' | 'permissionProfile/list', params: RecordValue,
  data: unknown[], signal?: AbortSignal) {
  for await (const { data: page } of nativePages(undefined, async cursor => {
    const response = await peer.request(method, { ...params, ...(cursor ? { cursor } : {}) }, { signal });
    if (!Array.isArray(response.data)) throw new Error(`Codex returned an invalid ${method} catalogue`);
    return { data: response.data, nextCursor: text(response.nextCursor) || undefined };
  }, signal)) data.push(...page);
}

export async function readCodexModels(peer: HarnessTransport, signal?: AbortSignal) {
  const data: unknown[] = [];
  try {
    await readCatalog(peer, 'model/list', {}, data, signal);
    return { data };
  } catch (error) {
    signal?.throwIfAborted();
    return { data, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export function codexModels(data: unknown[], serviceTier?: string): ExternalAgentCapabilities['models'] {
  return data.map(record).flatMap(model => {
    const id = text(model.model ?? model.id);
    if (!id) return [];
    const efforts = (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).map(record);
    const tier = serviceTierOption(model, serviceTier);
    return [{ id, name: text(model.displayName ?? id), ...(text(model.provider) ? { provider: text(model.provider) } : {}),
      thinkingLevels: efforts.map(value => text(value.reasoningEffort)).filter(Boolean),
      thinkingLabels: Object.fromEntries(efforts.flatMap(value => text(value.name) && text(value.reasoningEffort)
        ? [[text(value.reasoningEffort), text(value.name)]] : [])),
      ...(tier ? { configOptions: [tier] } : {}) }];
  });
}

export async function readCodexModeOptions(peer: HarnessTransport, cwd: string, signal?: AbortSignal) {
  const data: unknown[] = [];
  const [modeCatalog] = await Promise.all([
    peer.request('collaborationMode/list', {}, { signal }).catch((): RecordValue => ({})),
    readCatalog(peer, 'permissionProfile/list', { cwd }, data, signal).catch(() => {}),
  ]);
  signal?.throwIfAborted();
  const presets = (Array.isArray(modeCatalog.data) ? modeCatalog.data : []).map(record)
    .filter(preset => text(preset.mode) && text(preset.name));
  const modes = presets.map(preset => ({ id: text(preset.mode), name: text(preset.name) }));
  const profiles = data.map(record).flatMap(profile => {
    const id = text(profile.id), description = text(profile.description);
    return profile.allowed === true && id ? [{ value: id, name: id, ...(description ? { description } : {}) }] : [];
  });
  const permissionOption: ExternalAgentConfigOption | undefined = profiles.length
    ? { id: CODEX_PERMISSION_PROFILE_OPTION, name: 'Codex permissions', purpose: 'permission', type: 'select', options: profiles } : undefined;
  return { modes, presets, permissionOption };
}

export async function readCodexConfigurationOptions(peer: HarnessTransport, cwd: string, signal?: AbortSignal): Promise<ExternalAgentCapabilities> {
  const [models, { modes, permissionOption }] = await Promise.all([readCodexModels(peer, signal), readCodexModeOptions(peer, cwd, signal)]);
  return { resume: true, images: true, files: 'paths', steering: true, models: codexModels(models.data), modes,
    ...(permissionOption ? { configOptions: [permissionOption] } : {}),
    ...(models.error ? { modelsError: 'Codex did not return its model list.' } : {}) };
}
