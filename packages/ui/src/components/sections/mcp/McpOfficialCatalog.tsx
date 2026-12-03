import React from 'react';
import type { McpOfficialPreset, McpOfficialSetup } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { LeadIcon, ObjectRow } from '../shared/kit';
import { SettingsSection } from '../shared/SettingsSection';

const group = 'google-workspace';

export function McpOfficialCatalog({ presets, target, busy, onOpen, onInstall }: {
  presets: McpOfficialPreset[];
  target?: string;
  busy: boolean;
  onOpen(name: string): void;
  onInstall(setup: McpOfficialSetup): Promise<unknown>;
}) {
  const { t, locale } = useI18n();
  const [selection, select] = React.useState(target && target !== group ? target : '');
  const [googleOnly, setGoogleOnly] = React.useState(target === group);
  const [query, setQuery] = React.useState('');
  const language = locale.startsWith('zh') ? 'zh' : 'en';
  const selected = presets.find(preset => preset.id === selection);
  const visible = presets.filter(preset => (!googleOnly || preset.group === group)
    && (preset.name + ' ' + preset.description[language] + ' ' + (preset.group === group ? 'Google Workspace' : '')).toLowerCase().includes(query.trim().toLowerCase()));
  if (selected) return <div className="space-y-4">
    <Button variant="ghost" size="sm" onClick={() => select('')} disabled={busy}>{t('settings.mcp.official.back')}</Button>
    <SettingsSection title={selected.name} description={selected.description[language]}>
      {!!selected.existing.length && <div className="sk-pad space-y-2">
        <h3 className="typography-ui-label">{t('settings.mcp.official.existing')}</h3>
        <div className="flex flex-wrap gap-2">{selected.existing.map(name =>
          <Button key={name} variant="outline" size="sm" disabled={busy} onClick={() => onOpen(name)}>{name}</Button>)}</div>
      </div>}
      <McpOfficialForm preset={selected} busy={busy} onInstall={onInstall} />
    </SettingsSection>
  </div>;
  return <div className="space-y-4">
    {googleOnly && <Button variant="ghost" size="sm" onClick={() => setGoogleOnly(false)}>{t('settings.mcp.official.back')}</Button>}
    <Input value={query} onChange={event => setQuery(event.target.value)} aria-label={t('settings.mcp.official.search')} placeholder={t('settings.mcp.official.search')} />
    {[undefined, group].map(section => {
      const items = visible.filter(preset => preset.group === section);
      return items.length ? <SettingsSection key={section ?? 'services'} title={section ? 'Google Workspace' : undefined}>
        {items.map(preset => <ObjectRow key={preset.id} lead={<LeadIcon name="plug-2" />} title={preset.name} description={preset.description[language]}
          end={<Button size="sm" variant="outline" disabled={busy} onClick={() => select(preset.id)}>{t('settings.mcp.connect')}</Button>} />)}
      </SettingsSection> : null;
    })}
    {!visible.length && <p className="typography-meta text-muted-foreground">{t('settings.mcp.official.noResults')}</p>}
  </div>;
}

function McpOfficialForm({ preset, busy, onInstall }: {
  preset: McpOfficialPreset; busy: boolean; onInstall(setup: McpOfficialSetup): Promise<unknown>;
}) {
  const { t } = useI18n();
  const { id, auth } = preset;
  return <form className="sk-pad space-y-4" onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    void onInstall({ preset: id, name: field('name'),
      ...(auth === 'key' ? { key: field('key') } : auth === 'client-oauth' ? {
        clientId: field('clientId'), clientSecret: field('clientSecret'), write: data.has('write'),
      } : {}) });
  }}>
    <label className="block space-y-1.5">
      <span className="typography-ui-label">{t('settings.mcp.official.name')}</span>
      <Input name="name" placeholder={preset.id} required={!!preset.existing.length} disabled={busy} />
    </label>
    {auth === 'key' && <label className="block space-y-1.5">
      <span className="typography-ui-label">{t('settings.mcp.official.key')}</span>
      <Input name="key" type="password" autoComplete="off" spellCheck={false} required disabled={busy} />
    </label>}
    {auth === 'client-oauth' && <>
      <p className="typography-meta text-muted-foreground">{t('settings.mcp.official.credentials')}</p>
      <label className="block space-y-1.5"><span className="typography-ui-label">OAuth Client ID</span><Input name="clientId" autoComplete="off" spellCheck={false} required disabled={busy} /></label>
      <label className="block space-y-1.5"><span className="typography-ui-label">OAuth Client Secret</span><Input name="clientSecret" type="password" autoComplete="off" spellCheck={false} disabled={busy} /></label>
      {preset.optionalWrite && <label className="flex items-center gap-2 typography-meta">
        <input type="checkbox" name="write" disabled={busy} />{t('settings.mcp.official.write')}
      </label>}
    </>}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <Button type="submit" disabled={busy}>{t(auth === 'key' ? 'settings.mcp.connect' : 'settings.mcp.official.oauth')}</Button>
      <a href={preset.docs} target="_blank" rel="noreferrer" className="typography-meta text-primary underline-offset-4 hover:underline">{t('settings.mcp.official.docs')}</a>
    </div>
  </form>;
}
