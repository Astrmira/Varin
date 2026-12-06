import React from 'react';
import { createPortal } from 'react-dom';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { Ic, LinkRow, Section, useSettingsShell } from './kit';

interface Choice<T> { value: T; label: string; description?: string; }

export function MobileSettingChoice<T extends string>({ id, titleKey, value, options, onChange }: {
  id: string; titleKey: I18nKey; value: T; options: readonly Choice<T>[]; onChange(value: T): void;
}) {
  const { t } = useI18n();
  const title = t(titleKey);
  const { panel, panelTarget, openPanel } = useSettingsShell();
  return <>
    <LinkRow item={id} label={title} end={options.find(option => option.value === value)?.label} onClick={event => openPanel?.(id, titleKey, event.currentTarget)} />
    {panel === id && panelTarget && createPortal(<div className="sk-page">
      <Section panelClassName="sk-mobile-choices">
        <div role="radiogroup" aria-label={title}>
          {options.map(option => <label key={option.value} className="sk-row link">
            <input type="radio" name={id} checked={value === option.value} onChange={() => onChange(option.value)} />
            <span className="sk-rl"><span className="sk-t">{option.label}</span>{option.description && <span className="sk-d">{option.description}</span>}</span>
            {value === option.value && <Ic name="check" className="sk-mobile-choice-check" />}
          </label>)}
        </div>
      </Section>
    </div>, panelTarget)}
  </>;
}
