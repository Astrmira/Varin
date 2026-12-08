import React from 'react';
import type { ExternalInteractionField } from '@varin/application-client';
import { Input } from '@/components/ui/input';
import { QuestionChoices } from '@/components/ui/question-controls';
import { WorkButton } from '@/components/conversation/WorkProcessParts';
import { useI18n } from '@/lib/i18n';

export type QuestionFieldValue = string | number | boolean | string[];
export function QuestionFieldControl({ field, value, disabled, onChange }: {
  field: ExternalInteractionField; value: QuestionFieldValue | undefined; disabled: boolean; onChange(value: QuestionFieldValue | undefined): void;
}) {
  const id = React.useId();
  const { t } = useI18n();
  const options = field.type === 'boolean'
    ? [{ id: 'true', label: t('external.yes') }, { id: 'false', label: t('external.no') }]
    : field.options?.map(option => ({ id: option.value, label: option.label })) ?? [];
  const choice = field.type === 'boolean' || field.type === 'select' || field.type === 'multiselect';
  return <div className="question-field">
    <label id={id + '-label'} htmlFor={choice ? undefined : id} className="question-field-title">{field.label}{field.required ? ' *' : ''}</label>
    {choice ? <>
      <QuestionChoices name={id} labelledBy={id + '-label'} options={options} disabled={disabled}
        selected={Array.isArray(value) ? value : value === undefined ? [] : [String(value)]}
        multiple={field.type === 'multiselect'} onChange={selected =>
          onChange(field.type === 'multiselect' ? selected : field.type === 'boolean' ? selected[0] === 'true' : selected[0])} />
      {!field.required && field.type !== 'multiselect' && value !== undefined && <WorkButton disabled={disabled} onClick={() => onChange(undefined)}>{t('external.chooseValue')}</WorkButton>}
    </> : <Input id={id} disabled={disabled} aria-label={field.label} aria-describedby={id + '-description'}
      type={field.type === 'number' ? 'number' : 'text'} step={field.type === 'number' ? field.integer ? 1 : 'any' : undefined}
      min={field.minimum} max={field.maximum}
      value={value === undefined ? '' : String(value)} onChange={event => onChange(event.target.value)} />}
    <p id={id + '-description'} className="whitespace-pre-wrap typography-meta text-muted-foreground">{field.description}
      {field.integer && ' ' + t('external.integerField')}
      {field.minimum !== undefined && ' ' + t('external.minimumField', { value: field.minimum })}
      {field.maximum !== undefined && ' ' + t('external.maximumField', { value: field.maximum })}
      {field.minLength !== undefined && ' ' + t('external.minLengthField', { value: field.minLength })}
      {field.maxLength !== undefined && ' ' + t('external.maxLengthField', { value: field.maxLength })}
      {field.minItems !== undefined && ' ' + t('external.minItemsField', { value: field.minItems })}
      {field.maxItems !== undefined && ' ' + t('external.maxItemsField', { value: field.maxItems })}
    </p>
  </div>;
}
