import React from 'react';
import { isExternalInteractionValueValid, type ExternalHarness, type ExternalInteraction, type ExternalInteractionField, type ExternalInteractionResponse } from '@varin/application-client';
import { Input } from '@/components/ui/input';
import { QuestionChoices, QuestionSupplement } from '@/components/ui/question-controls';
import { WorkButton, WorkCard, WorkPanel } from '@/components/conversation/WorkProcessParts';
import { useI18n } from '@/lib/i18n';
import { ExternalToolPreview } from './ExternalToolPresentation';

type Value = string | number | boolean | string[];
function InteractionField({ field, value, disabled, onChange }: {
  field: ExternalInteractionField; value: Value | undefined; disabled: boolean; onChange(value: Value | undefined): void;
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

export function ExternalInteractionForm({ request, harness = 'acp', pending, respond }: {
  request: ExternalInteraction; harness?: ExternalHarness; pending: boolean; respond(value: ExternalInteractionResponse): void;
}) {
  const { t } = useI18n();
  const scope = React.useId();
  const [answers, setAnswers] = React.useState<Record<string, string[]>>({});
  const [free, setFree] = React.useState<Record<string, string>>({});
  const [value, setValue] = React.useState('');
  const [values, setValues] = React.useState<Record<string, Value | undefined>>(() =>
    Object.fromEntries((request.fields ?? []).map(field => [field.id, field.defaultValue])));
  const [error, setError] = React.useState('');
  const permission = request.kind === 'permission';
  const hasFields = Boolean(request.fields?.length || request.questions?.length || !request.options.length);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const fields: NonNullable<ExternalInteractionResponse['values']> = {};
    for (const field of request.fields ?? []) {
      const raw = values[field.id];
      if (raw === undefined || field.type === 'number' && raw === '') {
        if (field.required) { setError(t('external.requiredField', { name: field.label })); return; }
        continue;
      }
      const value = field.type === 'number' ? Number(raw) : raw;
      if (!isExternalInteractionValueValid(field, value)) { setError(t('external.invalidField', { name: field.label })); return; }
      fields[field.id] = value;
    }
    setError('');
    respond({
      ...(request.fields ? { values: fields } : {}),
      answers: Object.fromEntries((request.questions ?? []).map(q => [q.id,
        [...(answers[q.id] ?? []), ...(free[q.id]?.trim() ? [free[q.id]!] : [])]])),
      text: value,
    });
  };
  const actions = <>
    {request.options.map(option => <WorkButton key={option.id} disabled={pending} onClick={() => respond({ optionId: option.id })}>{option.label}</WorkButton>)}
    <WorkButton variant="ghost" disabled={pending} onClick={() => respond({ cancelled: true })}>{t('external.cancelInteraction')}</WorkButton>
  </>;
  return <WorkCard className="mb-3 max-h-[50vh] overflow-y-auto" tone="warning"
    icon={permission ? 'shield-check' : 'question'} label={request.title} title={t(permission ? 'chat.permission.title' : 'chat.questionCard.inputNeeded')}
    actions={!hasFields ? actions : undefined}>
    <div className="work-card-body">
      {request.preview ? <WorkPanel raw={request.detail && <pre className="work-raw whitespace-pre-wrap break-words">{request.detail}</pre>}>
        <ExternalToolPreview id={request.id} harness={harness} preview={request.preview} />
      </WorkPanel> : <>
        <p className="thread-permission-subject">{request.title}</p>
        {request.detail && <p className="whitespace-pre-wrap break-words typography-meta text-muted-foreground">{request.detail}</p>}
      </>}
    </div>
    {hasFields && <form noValidate className="thread-question-form" onSubmit={submit}>
      {error && <p role="alert" className="thread-question-error">{error}</p>}
      <div className="thread-question-body">
        {request.fields?.map(field => <InteractionField key={field.id} field={field} value={values[field.id]} disabled={pending}
          onChange={value => setValues(old => ({ ...old, [field.id]: value }))} />)}
        {request.questions?.map(q => {
          const name = scope + ':' + q.id;
          const change = (answer: string) => setFree(old => ({ ...old, [q.id]: answer }));
          return <fieldset key={q.id} className="question-field">
            <legend id={name + '-label'} className="question-field-title">{q.question}</legend>
            {q.options?.length ? <>
              <QuestionChoices name={name} labelledBy={name + '-label'} multiple={q.multiple} options={q.options.map(option => ({ ...option, id: option.label }))}
                selected={answers[q.id] ?? []} disabled={pending} onChange={answer => setAnswers(old => ({ ...old, [q.id]: answer }))} />
              <QuestionSupplement label={q.question + ' · ' + t('external.answer')} disabled={pending} value={free[q.id] ?? ''} onChange={change} />
            </> : <textarea className="question-text-input" aria-label={q.question} disabled={pending}
              value={free[q.id] ?? ''} onChange={event => change(event.target.value)} />}
          </fieldset>;
        })}
        {!request.options.length && !request.questions?.length && !request.fields?.length &&
          <textarea className="question-text-input min-h-20" aria-label={t('external.answer')} disabled={pending}
            value={value} onChange={event => setValue(event.target.value)} />}
      </div>
      <footer className="thread-question-actions flex-wrap">
        {actions}
        {!request.options.length && <WorkButton type="submit" variant="default" disabled={pending}>{t('external.confirm')}</WorkButton>}
      </footer>
    </form>}
  </WorkCard>;
}
