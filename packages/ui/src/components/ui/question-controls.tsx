import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import './question-controls.css';

/** Native inputs retain radio navigation and checkbox semantics; the row owns the presentation. */
export function QuestionChoices({ name, labelledBy, options, selected, multiple = false, disabled, onChange }: {
  name: string;
  labelledBy: string;
  options: readonly { id: string; label: string; description?: string | undefined }[];
  selected: readonly string[];
  multiple?: boolean;
  disabled?: boolean;
  onChange(selected: string[]): void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState('');
  const [open, setOpen] = React.useState(false);
  const search = React.useRef<HTMLInputElement>(null);
  const searchable = options.length > 7;
  const filter = query.trim().toLocaleLowerCase();
  const visible = searchable ? options.filter(option => option.label.toLocaleLowerCase().includes(filter)) : options;
  const choices = <div className="question-choices" role={multiple ? 'group' : 'radiogroup'} aria-labelledby={labelledBy}>
    {visible.map(option => {
      const checked = selected.includes(option.id);
      return <label key={option.id} className="question-choice" data-selected={checked} data-disabled={disabled || undefined}>
        <input type={multiple ? 'checkbox' : 'radio'} name={name} value={option.id} checked={checked} disabled={disabled}
          onChange={() => {
            onChange(multiple ? checked ? selected.filter(id => id !== option.id) : [...selected, option.id] : [option.id]);
            if (searchable && !multiple) { setOpen(false); setQuery(''); }
          }} />
        <span className="question-choice-mark" data-multiple={multiple} aria-hidden="true">{multiple ? <Icon name="check" /> : <span />}</span>
        <span className="question-choice-label">{option.label}{option.description && <span className="mt-1 block typography-micro text-muted-foreground">{option.description}</span>}</span>
      </label>;
    })}
  </div>;
  const count = multiple && <span className="question-selection-count">{t('ui.question.selectedCount', { count: selected.length })}</span>;
  if (!searchable) return <>{choices}{count}</>;
  const summary = options.find(option => option.id === selected[0])?.label;
  return <Popover.Root open={open && !disabled} onOpenChange={value => { setOpen(value); if (!value) setQuery(''); }}>
    <Popover.Trigger type="button" disabled={disabled} className="question-choice-trigger">
      <span>{multiple ? count : summary || t('ui.question.chooseOption')}</span><Icon name="arrow-down-s" aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner sideOffset={5} className="question-choice-positioner" collisionPadding={12}>
      <Popover.Popup className="question-choice-popup" initialFocus={search}>
        <input ref={search} type="search" className="question-choice-search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label={t('ui.question.searchOptions')} placeholder={t('ui.question.searchOptions')} />
        {visible.length ? choices : <p role="status" className="question-selection-count px-2 py-1">{t('ui.question.noOptions')}</p>}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}

/** Keep a collapsed answer mounted so reversing the animation never discards a draft. */
export function QuestionSupplement({ value, onChange, disabled, label, placeholder }: {
  value: string; onChange(value: string): void; disabled?: boolean; label?: string; placeholder?: string;
}) {
  const { t } = useI18n();
  const id = React.useId();
  const [expanded, setExpanded] = React.useState<boolean>();
  const open = expanded ?? Boolean(value);
  const trigger = React.useRef<HTMLButtonElement>(null), input = React.useRef<HTMLTextAreaElement>(null);
  const focusInput = React.useRef(false);
  React.useLayoutEffect(() => {
    if (open && focusInput.current) input.current?.focus({ preventScroll: true });
    if (!open && document.activeElement === input.current) trigger.current?.focus({ preventScroll: true });
    focusInput.current = false;
  }, [open]);
  return <div className="question-supplement" data-open={open}>
    <button ref={trigger} type="button" className="question-supplement-toggle" disabled={disabled} aria-expanded={open} aria-controls={id}
      onClick={() => { focusInput.current = !open; setExpanded(!open); }}>
      <Icon name="arrow-right-s" aria-hidden="true" /><span>{label ?? t('ui.question.supplement')}</span>
      {!open && value && <span className="question-supplement-preview">{value}</span>}
    </button>
    <div id={id} className="question-supplement-reveal" aria-hidden={!open} inert={!open}>
      <div><textarea ref={input} className="question-text-input" rows={2} value={value} disabled={disabled}
        aria-label={label ?? t('ui.question.supplement')} placeholder={placeholder ?? t('ui.question.supplementPlaceholder')}
        onInput={event => onChange(event.currentTarget.value)} /></div>
    </div>
  </div>;
}
