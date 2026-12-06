import React from 'react';
import type { McpOfficialPreset, McpOfficialSetup } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';

export function McpMarketplaceAction({ preset, busy, install, manage, reveal }: {
  preset: McpOfficialPreset;
  busy: boolean;
  install(setup: McpOfficialSetup): void;
  manage(name: string): void;
  reveal?: boolean;
}) {
  const { t } = useI18n();
  const [adding, setAdding] = React.useState(false);
  const expanded = adding || (!!reveal && preset.auth !== 'oauth' && !preset.existing.length);
  const { id, auth, catalog, url } = preset;
  const source = { preset: id, catalog, url };
  return <div className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      {preset.existing.map(name => <Button key={name} size="sm" variant="outline" title={name} onClick={() => manage(name)}>
        {preset.existing.length === 1 ? t('settings.mcp.manageConnection') : name}
      </Button>)}
      {!expanded ? <Button size="sm" disabled={busy} variant={preset.existing.length ? 'ghost' : 'default'} onClick={() => {
        if (auth === 'oauth' && !preset.existing.length) install(source);
        else setAdding(true);
      }}>{t(preset.existing.length ? 'settings.mcp.addConnection' : 'settings.mcp.installMarketplace')}</Button> : null}
      <a href={preset.docs} target="_blank" rel="noreferrer" className="typography-meta text-primary underline-offset-4 hover:underline">{t('settings.mcp.official.docs')}</a>
    </div>
    {expanded ? <form className="max-w-lg space-y-3" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const field = (name: string) => String(data.get(name) ?? '').trim();
      install({ ...source, name: field('name'), ...(auth === 'key' ? { key: field('key') } : auth === 'client-oauth' ? {
        clientId: field('clientId'), clientSecret: field('clientSecret'), write: data.has('write'),
      } : {}) });
    }}>
      <p className="break-all typography-micro text-muted-foreground" title={url}>{new URL(url).host}</p>
      <label className="block space-y-1.5">
        <span className="typography-ui-label">{t('settings.mcp.official.name')}</span>
        <Input name="name" placeholder={id} required={!!preset.existing.length} disabled={busy} />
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
      <Button type="submit" disabled={busy}>{t(auth === 'key' ? 'settings.mcp.connect' : 'settings.mcp.official.oauth')}</Button>
    </form> : null}
  </div>;
}
