import React from 'react';
import { modelThinkingConfiguration, type ChannelModel, type ChannelTypeInfo, type ModelCatalogField, type ModelConnectionOptions, type ModelThinkingConfiguration } from '@varin/application-client';
import type { JsonValue } from '@varin/protocol';
import { SettingsFieldRow, SettingsSection, SettingsStackedField } from '../shared/SettingsSection';
import { SettingsDisclosure } from '../shared/SettingsDisclosure';
import { Avatar, Note, ObjectHeader, Section, useSettingsShell } from '../shared/kit';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { ModelLogo } from '@/components/ui/ModelLogo';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { ModelCommonSettings } from './ModelCommonSettings';
import { ModelApiSettings } from './ModelApiSettings';
import { ModelTokenizerSettings } from './ModelTokenizerSettings';
import { ModelPricingSettings } from './ModelPricingSettings';
import { ModelAutoSaveField } from './ModelAutoSaveField';
import { ModelFieldContext } from './model-field-context';
import { ModelFieldLabel } from './ModelFieldStatus';
import { ModelTestPopover, type TestModel } from './ModelTestPopover';
import './model-connections.css';

interface Props {
  model: ChannelModel;
  type: ChannelTypeInfo;
  defaults?: ChannelModel;
  reset: number;
  serviceName: string;
  saving: boolean;
  error: string | null;
  connectionKey: string;
  inheritedImageApi?: string;
  inheritedDecisionApi?: string;
  inheritedPaths?: ModelConnectionOptions['paths'];
  onChange(patch: Partial<ChannelModel>): void;
  onFollow(field: ModelCatalogField): void;
  onRemove(): void;
  onBack(): void;
  onReload(): void;
  onTest: TestModel;
}

const budgetProtocols = ['anthropic-messages', 'google-generative-ai', 'google-vertex', 'bedrock-converse-stream', 'openai-completions'];
const reasoningFormats = ['standard', 'deepseek', 'qwen', 'qwen-chat-template', 'openrouter', 'zai', 'together', 'ant-ling', 'string-thinking'];

function needsBudgetRequestField(model: ChannelModel, protocol: string) {
  return model.reasoning && modelThinkingConfiguration(model).mode === 'budget' && protocol === 'openai-completions'
    && model.compat?.thinkingFormat !== 'openrouter';
}

function validModel(model: ChannelModel, serviceProtocol: string) {
  const tokenizer = model.tokenizer;
  const source = tokenizer?.kind === 'encoding' ? tokenizer.name : tokenizer?.kind === 'huggingface' ? tokenizer.repository
    : tokenizer?.kind === 'url' ? tokenizer.url : tokenizer?.kind === 'file' ? tokenizer.path : undefined;
  if (!model.operations.length || tokenizer && !source?.trim()) return false;
  if (!model.operations.includes('chat') || !model.reasoning) return true;
  const thinking = modelThinkingConfiguration(model);
  if (thinking.mode === 'levels') return thinking.levels.length > 0;
  if (thinking.mode === 'budget') {
    return Number.isSafeInteger(thinking.tokens) && thinking.tokens > 0
      && (!needsBudgetRequestField(model, model.protocol ?? serviceProtocol) || Boolean(model.compat?.thinkingTokenBudgetField));
  }
  return true;
}

export function ModelConfiguration(props: Props) {
  const { t } = useI18n();
  const { serviceName, error, onBack, onReload } = props;
  const backLabel = t('settings.models.backToModels', { service: serviceName });
  const errorNotice = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (error) errorNotice.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  return <div className="model-configuration-page">
    <Button variant="ghost" size="sm" className="model-configuration-back -ms-2 mb-3 max-w-full text-muted-foreground"
      onClick={onBack} aria-label={backLabel}>
      <Icon name="arrow-left-s" className="size-4" /><span className="truncate">{backLabel}</span>
    </Button>
    {error ? <div ref={errorNotice}><Note kind="err" className="mb-4" actions={<Button variant="ghost" size="sm" onClick={onReload}>{t('settings.models.reloadModels')}</Button>}>{error}</Note></div> : null}
    <ModelConfigurationFields {...props} />
  </div>;
}

/** Invalid multi-control combinations stay local until the model is coherent again. */
function ModelConfigurationFields({ model: saved, reset, type, defaults, serviceName, saving, error, connectionKey, inheritedImageApi, inheritedDecisionApi, inheritedPaths, onChange, onFollow, onRemove, onTest }: Props) {
  const { t } = useI18n();
  const { mobileLayout } = useSettingsShell();
  const [model, setModel] = React.useState(saved);
  const local = React.useRef(saved);
  const unsaved = React.useRef<Partial<ChannelModel>>({});
  const appliedReset = React.useRef(reset);
  const [restored, setRestored] = React.useState<Partial<Record<ModelCatalogField, number>>>({});
  React.useLayoutEffect(() => {
    if (reset !== appliedReset.current) {
      appliedReset.current = reset;
      unsaved.current = {};
    }
    local.current = { ...saved, ...unsaved.current };
    setModel(local.current);
  }, [saved, reset]);

  const chat = model.operations.includes('chat');
  const thinking = modelThinkingConfiguration(model);
  const protocol = model.protocol ?? type.protocol;
  const budgetSupported = budgetProtocols.includes(protocol)
    && !(protocol === 'anthropic-messages' && (model.compat?.forceAdaptiveThinking === true || model.compat?.supportsMidConvoEffort === true));
  const modes: ModelThinkingConfiguration['mode'][] = ['levels', 'switch', 'fixed', ...(budgetSupported ? ['budget' as const] : [])];
  const valid = (value: ChannelModel) => validModel(value, type.protocol);
  const update = (patch: Partial<ChannelModel>) => {
    const next = { ...local.current, ...patch };
    local.current = next;
    setModel(next);
    unsaved.current = { ...unsaved.current, ...patch };
    if (valid(next)) {
      const commit = unsaved.current;
      unsaved.current = {};
      onChange(commit);
    } else if (valid({ ...saved, ...patch })) {
      // An unfinished thinking or tokenizer edit still allows unrelated fields to save.
      for (const key of Object.keys(patch) as (keyof ChannelModel)[]) delete unsaved.current[key];
      onChange(patch);
    }
  };
  const changeOperation = (operation: ChannelModel['operations'][number], checked: boolean) => {
    const operations = checked ? [...model.operations, operation] : model.operations.filter(value => value !== operation);
    update({ operations, ...(!operations.includes('decision') ? { decision: undefined } : {}),
      ...(!operations.some(value => value === 'image-generation' || value === 'image-editing') ? { image: undefined } : {}) });
  };
  const changeMode = (mode: ModelThinkingConfiguration['mode']) => {
    if (mode === thinking.mode) return;
    update({ thinking: mode === 'levels' ? { mode, levels: [], allowOff: true }
      : mode === 'budget' ? { mode, tokens: 8192, allowOff: true } : { mode } });
  };

  const displayName = model.name || model.id;
  const nameLabel = t('settings.models.displayName');
  const requestIdLabel = t('settings.models.requestModelId');
  return <ModelFieldContext.Provider value={{ model, defaults, reset, restored, onFollow: field => {
    delete unsaved.current[field];
    setRestored(previous => ({ ...previous, [field]: (previous[field] ?? 0) + 1 }));
    onFollow(field);
  } }}>
    <ObjectHeader
      avatar={<Avatar><ModelLogo modelId={model.id} requestModelId={model.requestModelId} displayName={displayName} className="size-5" /></Avatar>}
      title={mobileLayout ? saved.name || saved.id : <span data-model-title tabIndex={-1} title={displayName}>{displayName}</span>}
      sub={<span>{displayName === model.id ? serviceName : `${serviceName} · ${model.id}`}</span>}
      actions={<>
        <label className="flex items-center gap-2 typography-meta">
          {t('settings.models.enabled')}
          <Switch aria-label={`${t('settings.models.enabled')}: ${displayName}`} checked={model.enabled} onCheckedChange={enabled => update({ enabled })} />
        </label>
        {chat ? <ModelTestPopover model={model} connectionKey={connectionKey} disabled={saving || Boolean(error) || !valid(model)} onTest={onTest} /> : null}
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={t('settings.models.modelActions')} />}>
            <Icon name="more" className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem variant="destructive" disabled={saving} onClick={() => {
              if (window.confirm(t('settings.models.removeModelConfirm'))) onRemove();
            }}>
              <Icon name="delete-bin" />{t('settings.models.removeModel')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>}
    />
    <p role="status" className="model-configuration-save typography-micro text-muted-foreground">
      {saving ? t('settings.common.actions.saving') : !error ? t('settings.models.instantSave') : ''}
    </p>
    <SettingsSection title={t('settings.models.basic')}>
      <SettingsFieldRow className="model-configuration-text-row" label={<ModelFieldLabel field="name">{nameLabel}</ModelFieldLabel>}>
        <ModelAutoSaveField catalogField="name" aria-label={nameLabel} value={model.name} onCommit={name => update({ name })}
          validate={value => value.trim() ? null : t('settings.models.requiredValue')} />
      </SettingsFieldRow>
      <SettingsFieldRow className="model-configuration-text-row" label={<ModelFieldLabel field="requestModelId">{requestIdLabel}</ModelFieldLabel>}
        info={t('settings.models.requestModelIdHint')}>
        <ModelAutoSaveField catalogField="requestModelId" aria-label={requestIdLabel} placeholder={model.id} value={model.requestModelId ?? ''}
          onCommit={requestModelId => update({ requestModelId: requestModelId?.trim() || undefined })} />
      </SettingsFieldRow>
      <SettingsFieldRow className="model-configuration-operations" label={<ModelFieldLabel field="operations">{t('settings.models.modelUses')}</ModelFieldLabel>}>
        {type.operations.length > 1 ? <div className="space-y-2">
          <div className="model-configuration-operations-grid grid grid-cols-3 gap-x-3 gap-y-1">
            {type.operations.map(operation => <label key={operation} className="inline-flex min-h-7 items-center gap-2 typography-meta">
              <Checkbox checked={model.operations.includes(operation)} ariaLabel={t(`settings.models.operation.${operation}`)}
                onChange={checked => changeOperation(operation, checked)} />
              {t(`settings.models.operation.${operation}`)}
            </label>)}
          </div>
          {!model.operations.length ? <p role="alert" className="typography-micro text-destructive">{t('settings.models.chooseOperation')}</p> : null}
        </div> : model.operations.map(operation => <span key={operation} className="typography-meta text-muted-foreground">{t(`settings.models.operation.${operation}`)}</span>)}
      </SettingsFieldRow>
    </SettingsSection>
    {chat ? <SettingsSection title={t('settings.models.capabilitiesThinking')}>
      <ModelCommonSettings model={model} group="capabilities" disabled={false} onChange={update}>
        <SettingsFieldRow label={<ModelFieldLabel field="thinking">{t('settings.models.thinkingMode')}</ModelFieldLabel>}>
          <Select value={thinking.mode} onValueChange={mode => changeMode(mode as ModelThinkingConfiguration['mode'])}>
            <SelectTrigger size="settings" aria-label={t('settings.models.thinkingMode')}><SelectValue /></SelectTrigger>
            <SelectContent>{modes.map(mode => <SelectItem key={mode} value={mode}>{t(`settings.models.thinkingMode.${mode}`)}</SelectItem>)}</SelectContent>
          </Select>
        </SettingsFieldRow>
        {needsBudgetRequestField(model, protocol) ? <SettingsFieldRow className="model-configuration-text-row" label={t('settings.models.budgetField')}>
          <ModelAutoSaveField catalogField="compat" aria-label={t('settings.models.budgetField')}
            value={String(model.compat?.thinkingTokenBudgetField ?? '')} placeholder="thinking_token_budget"
            validate={value => value.trim() ? null : t('settings.models.invalidBudget')}
            onCommit={value => update({ compat: { ...local.current.compat, thinkingTokenBudgetField: value.trim() } })} />
        </SettingsFieldRow> : null}
      </ModelCommonSettings>
    </SettingsSection> : null}
    <Section>
      <SettingsDisclosure title={t('settings.models.modelDescription')} summary={chat ? t('settings.models.descriptionDispatchHint') : undefined}>
        <SettingsStackedField label={<ModelFieldLabel field="description">{t('settings.models.modelDescription')}</ModelFieldLabel>}>
          <ModelAutoSaveField catalogField="description" multiline rows={4} aria-label={t('settings.models.modelDescription')}
            value={model.description ?? ''} onCommit={description => update({ description })} />
        </SettingsStackedField>
      </SettingsDisclosure>
      <SettingsDisclosure title={t('settings.models.capacityPricing')}>
        <SettingsSection className="first" title={t('settings.models.capacity')}>
          <ModelCommonSettings model={model} group="capacity" disabled={false} onChange={update} />
        </SettingsSection>
        <ModelPricingSettings model={model} disabled={false} onChange={update} />
      </SettingsDisclosure>
      <SettingsDisclosure title={t('settings.models.advancedInterface')}>
        {chat ? <SettingsSection className="first" title={t('settings.models.interface')}>
          {(type.protocols?.length ?? 0) > 1 ? <SettingsFieldRow label={<ModelFieldLabel field="protocol">{t('settings.models.protocol')}</ModelFieldLabel>}>
            <Select value={protocol} onValueChange={value => update({ protocol: value })}>
              <SelectTrigger size="settings" aria-label={t('settings.models.protocol')}><SelectValue /></SelectTrigger>
              <SelectContent>{type.protocols!.map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
            </Select>
          </SettingsFieldRow> : null}
          {model.reasoning && protocol === 'openai-completions' ? <SettingsFieldRow label={t('settings.models.thinkingFormat')}>
            <Select value={String(model.compat?.thinkingFormat ?? 'standard')} onValueChange={value => {
              const compat = { ...model.compat };
              if (value === 'standard') delete compat.thinkingFormat;
              else compat.thinkingFormat = value;
              update({ compat });
            }}>
              <SelectTrigger size="settings" aria-label={t('settings.models.thinkingFormat')}><SelectValue /></SelectTrigger>
              <SelectContent>{reasoningFormats.map(format => <SelectItem key={format} value={format}>{format === 'standard' ? 'reasoning_effort' : format}</SelectItem>)}</SelectContent>
            </Select>
          </SettingsFieldRow> : null}
          <ModelTokenizerSettings model={model} disabled={false} onChange={update} />
        </SettingsSection> : null}
        <ModelApiSettings model={model} type={type} disabled={false} inheritedImageApi={inheritedImageApi}
          inheritedDecisionApi={inheritedDecisionApi} inheritedPaths={inheritedPaths} onChange={update} />
        <SettingsSection title={t('settings.models.rawParameters')} className="model-configuration-raw" raw>
          {(['parameters', ...(['compat', 'thinkingLevelMap', 'image'] as const).filter(field => model[field] !== undefined
            || (field === 'image' ? model.operations.some(operation => operation === 'image-generation' || operation === 'image-editing') : chat))] as const).map(field =>
            <SettingsStackedField key={field} label={<ModelFieldLabel field={field}>{t(`settings.models.${field}`)}</ModelFieldLabel>} controlClassName="max-w-none">
              <ModelAutoSaveField catalogField={field} multiline rows={4} className="font-mono typography-micro"
                value={model[field] === undefined ? '' : JSON.stringify(model[field], null, 2)} aria-label={t(`settings.models.${field}`)} validate={value => {
                  if (!value.trim()) return null;
                  try {
                    const object = JSON.parse(value);
                    if (object && typeof object === 'object' && !Array.isArray(object)) return null;
                  } catch { /* Show the same message for invalid input and non-object JSON. */ }
                  return t('settings.models.invalidObject');
                }} onCommit={value => update({ [field]: value.trim() ? JSON.parse(value) as Record<string, JsonValue> : undefined })} />
            </SettingsStackedField>)}
        </SettingsSection>
      </SettingsDisclosure>
    </Section>
  </ModelFieldContext.Provider>;
}
