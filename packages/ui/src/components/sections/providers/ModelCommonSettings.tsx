import React from 'react';
import { MODEL_THINKING_EFFORTS, modelThinkingConfiguration, type ChannelModel } from '@varin/application-client';
import { isModelThinkingConfiguration } from '@varin/protocol';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { useI18n, getCurrentIntlLocale } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { ModelAutoSaveField } from './ModelAutoSaveField';
import { ModelFieldLabel } from './ModelFieldStatus';
import { SettingsFieldRow, SettingsInset } from '../shared/SettingsSection';

const CAPACITY_PRESETS = { contextWindow: [128000, 256000, 512000, 1000000], maxOutputTokens: [8000, 16000, 32000, 64000, 128000, 256000] };
const capacity = (value: string): number | undefined => {
  if (!value.trim()) return undefined;
  const match = /^(.*?)\s*([km])$/i.exec(value.trim());
  return match ? Number(match[1]) * (match[2]!.toLowerCase() === 'm' ? 1000000 : 1000) : Number(value);
};

export function ModelCommonSettings({ model, disabled, onChange, group, children }: {
  model: ChannelModel; disabled: boolean; onChange(patch: Partial<ChannelModel>): void;
  group: 'capabilities' | 'capacity'; children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const chat = model.operations.includes('chat');
  const thinking = modelThinkingConfiguration(model);
  if (group === 'capacity') return <>
    {(['contextWindow', ...(chat ? ['maxOutputTokens' as const] : [])] as const).map(field => <SettingsFieldRow key={field} className="model-configuration-text-row" label={<ModelFieldLabel field={field}>{t(field === 'contextWindow' ? 'settings.models.context' : 'settings.models.output')}</ModelFieldLabel>}>
      <ModelAutoSaveField catalogField={field} aria-label={t(field === 'contextWindow' ? 'settings.models.context' : 'settings.models.output')} placeholder={t('settings.models.unspecified')} value={String(model[field] ?? '')} disabled={disabled}
        presets={[{ value: '', label: t('settings.models.unspecified') }, ...CAPACITY_PRESETS[field].map(tokens => ({ value: String(tokens), label: tokens >= 1000000 ? `${tokens / 1000000}M` : `${tokens / 1000}K`, detail: tokens.toLocaleString(getCurrentIntlLocale()) }))]}
        validate={value => capacity(value) === undefined || Number.isSafeInteger(capacity(value)) && capacity(value)! > 0 ? null : t('settings.models.invalidCapacity')}
        onCommit={value => onChange({ [field]: capacity(value) })} />
    </SettingsFieldRow>)}
  </>;
  if (!chat) return null;
  return <>
    <SettingsFieldRow label={<ModelFieldLabel field="input">{t('settings.models.imageInput')}</ModelFieldLabel>}><Switch aria-label={t('settings.models.imageInput')} checked={model.input?.includes('image') ?? false} disabled={disabled} onCheckedChange={enabled => onChange({ input: enabled ? ['text', 'image'] : ['text'] })} /></SettingsFieldRow>
    <SettingsFieldRow label={<ModelFieldLabel field="reasoning">{t('settings.models.reasoning')}</ModelFieldLabel>}><Switch aria-label={t('settings.models.reasoning')} checked={model.reasoning === true} disabled={disabled} onCheckedChange={enabled => onChange({ reasoning: enabled,
      ...(enabled && !model.thinking ? { thinking: { mode: 'levels', levels: [], allowOff: true } }
        : !enabled && model.thinking && !isModelThinkingConfiguration(model.thinking) ? { thinking: undefined } : {}),
    })} /></SettingsFieldRow>
    {model.reasoning ? <>
      {children}
      {thinking.mode === 'levels' ? <SettingsInset className="space-y-2">
        <p className="typography-meta">{t('settings.models.availableLevels')}</p>
        <div role="group" aria-label={t('settings.models.availableLevels')} className="flex flex-wrap gap-2">
          {MODEL_THINKING_EFFORTS.map(effort => {
            const selected = thinking.levels.includes(effort);
            return <Button
              key={effort}
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-pressed={selected}
              className={cn('rounded-lg border px-3', selected ? 'border-foreground/40 bg-foreground/10' : 'border-border/60 text-muted-foreground')}
              onClick={() => onChange({ thinking: { ...thinking, levels: MODEL_THINKING_EFFORTS.filter(value => value === effort ? !selected : thinking.levels.includes(value)) } })}
            >{t(`settings.agents.thinking.${effort}`)}</Button>;
          })}
        </div>
        {!thinking.levels.length ? <p role="alert" className="typography-micro text-destructive">{t('settings.models.chooseLevels')}</p> : null}
      </SettingsInset> : null}
      {thinking.mode === 'budget' ? <SettingsFieldRow className="model-configuration-text-row" label={t('settings.models.thinkingTokens')}><ModelAutoSaveField catalogField="thinking" type="number" min="1" step="1" aria-label={t('settings.models.thinkingTokens')} value={String(thinking.tokens)} disabled={disabled}
        validate={value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? null : t('settings.models.invalidBudget')}
        onCommit={value => onChange({ thinking: { ...thinking, tokens: Number(value) } })} /></SettingsFieldRow> : null}
      {thinking.mode === 'levels' || thinking.mode === 'budget' ? <SettingsFieldRow label={t('settings.models.allowOff')}>
        <Checkbox ariaLabel={t('settings.models.allowOff')} checked={thinking.allowOff} disabled={disabled} onChange={allowOff => onChange({ thinking: { ...thinking, allowOff } })} />
      </SettingsFieldRow> : null}
    </> : null}
  </>;
}
