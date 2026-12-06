import React from 'react';
import type { ChannelModel, ModelTokenizer } from '@varin/application-client';
import { ModelAutoSaveField } from './ModelAutoSaveField';
import { ModelFieldLabel } from './ModelFieldStatus';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useI18n } from '@/lib/i18n';
import { SettingsFieldRow, SettingsInset } from '../shared/SettingsSection';

export function ModelTokenizerSettings({ model, disabled, onChange }: {
  model: ChannelModel; disabled: boolean; onChange(patch: Partial<ChannelModel>): void;
}) {
  const { t } = useI18n();
  const source = model.tokenizer;
  const value = source?.kind === 'encoding' ? source.name : source?.kind === 'huggingface' ? source.repository
    : source?.kind === 'url' ? source.url : source?.kind === 'file' ? source.path : '';
  const valid = !source || value.trim().length > 0;
  const changeKind = (kind: ModelTokenizer['kind'] | 'auto') => onChange({ tokenizer: kind === 'auto' ? undefined
    : kind === 'encoding' ? { kind, name: 'o200k_base' } : kind === 'huggingface' ? { kind, repository: '' }
      : kind === 'url' ? { kind, url: '' } : { kind, path: '' } });
  const changeValue = (value: string) => {
    if (!source) return;
    onChange({ tokenizer: source.kind === 'encoding' ? { ...source, name: value } : source.kind === 'huggingface' ? { ...source, repository: value }
      : source.kind === 'url' ? { ...source, url: value } : { ...source, path: value } });
  };
  return <>
    <SettingsFieldRow label={<ModelFieldLabel field="tokenizer">{t('settings.models.tokenizer')}</ModelFieldLabel>}>
      <Select value={source?.kind ?? 'auto'} disabled={disabled} onValueChange={value => changeKind(value as ModelTokenizer['kind'] | 'auto')}>
        <SelectTrigger size="settings" aria-label={t('settings.models.tokenizer')}><SelectValue /></SelectTrigger>
        <SelectContent>{(['auto', 'encoding', 'huggingface', 'url', 'file'] as const).map(kind => <SelectItem key={kind} value={kind}>{t(`settings.models.tokenizer.${kind}`)}</SelectItem>)}</SelectContent>
      </Select>
    </SettingsFieldRow>
    {source ? <SettingsFieldRow className="model-configuration-text-row" label={t('settings.models.tokenizer.source')}>
      <ModelAutoSaveField catalogField="tokenizer" aria-label={t('settings.models.tokenizer.source')} value={value} disabled={disabled} onCommit={changeValue} validate={text => text.trim() ? null : t('settings.models.tokenizer.required')}
        placeholder={source.kind === 'encoding' ? 'o200k_base' : source.kind === 'huggingface' ? 'organization/model' : source.kind === 'url' ? 'https://…/tokenizer.json' : t('settings.models.tokenizer.filePlaceholder')} />
    </SettingsFieldRow> : null}
    {source?.kind === 'huggingface' ? <SettingsFieldRow className="model-configuration-text-row" label={t('settings.models.tokenizer.revision')}>
      <ModelAutoSaveField catalogField="tokenizer" aria-label={t('settings.models.tokenizer.revision')} value={source.revision ?? ''} disabled={disabled}
        onCommit={value => onChange({ tokenizer: { ...source, revision: value || undefined } })} />
    </SettingsFieldRow> : null}
    <SettingsInset className="typography-micro text-muted-foreground">
      {t('settings.models.tokenizer.description')}
      {!valid ? <p role="alert" className="mt-1 text-destructive">{t('settings.models.tokenizer.required')}</p> : null}
    </SettingsInset>
  </>;
}
