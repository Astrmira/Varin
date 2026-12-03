import React from 'react';
import type { McpOfficialPreset, McpOfficialSetup, PluginDiscoverySnapshot, PluginDiscoveryEntry } from '@varin/application-client';
import type { VarinExtensionCatalogEntry, VarinExtensionPackageSource } from '@varin/extension-contract';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { matchesPluginQuery } from './plugin-center-state';
import { McpMarketplaceAction } from './McpMarketplaceAction';

function DiscoveryCard({ listing, installed, busy, onPreview, onManage }: { listing: PluginDiscoveryEntry; installed: boolean; busy: boolean; onPreview(source: VarinExtensionPackageSource, extensionId: string): void; onManage(id: string): void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = React.useState(false);
  const entry = listing.entry;
  const repository = entry.repository ?? entry.homepage;
  return <article className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 p-3 @xl:flex-row">
    <div className="flex min-w-0 flex-1 items-start gap-3">
      {entry.icon ? <img src={entry.icon} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-9 shrink-0 rounded-md object-contain" /> : <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-md bg-interactive-hover">◇</span>}
      <div className="min-w-0 flex-1 space-y-1">
        <h2 className="truncate typography-ui-label" title={entry.displayName ?? entry.id}>{entry.displayName ?? entry.id}</h2>
        {entry.description ? <><p className={`break-words typography-meta text-muted-foreground ${expanded ? '' : 'line-clamp-2'}`}>{entry.description}</p>
          <button className="typography-micro text-muted-foreground underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? 'settings.plugins.hideDetails' : 'settings.plugins.details')}</button></> : null}
        <p className="break-words typography-micro text-muted-foreground">{[entry.author, ...(entry.categories ?? [])].filter(Boolean).join(' · ')}</p>
        <p className="truncate typography-micro text-muted-foreground" title={listing.catalogs.join('\n')}>{listing.catalogs.join(' · ')}</p>
      </div>
    </div>
    <div className="flex shrink-0 flex-wrap items-start gap-2 @xl:flex-col @xl:items-end">
      <Button size="sm" disabled={busy} variant={installed ? 'outline' : 'default'} onClick={() => installed ? onManage(entry.id) : onPreview(entry.source, entry.id)}>{t(installed ? 'settings.plugins.manage' : busy ? 'settings.plugins.preparing' : 'settings.plugins.preview')}</Button>
      {repository && /^https?:\/\//.test(repository) ? <a className="typography-micro underline" href={repository} target="_blank" rel="noopener noreferrer">{t('settings.plugins.repository')} ↗</a> : null}
    </div>
  </article>;
}
export function PluginDiscovery({ snapshot, installed, query, category, busy, onPreview, onManage, installMcp, manageMcp, mcpBusy, revealMcp, loading = false }: {
  snapshot: PluginDiscoverySnapshot | null; installed: VarinExtensionCatalogEntry[]; query: string; category: string; busy: string | null; loading?: boolean;
  onPreview(source: VarinExtensionPackageSource, extensionId: string): void; onManage(id: string): void;
  installMcp(setup: McpOfficialSetup): void; manageMcp(name: string): void; mcpBusy: boolean; revealMcp?: string;
}) {
  const { t, locale } = useI18n();
  const language = locale.startsWith('zh') ? 'zh' : 'en';
  const entries = snapshot?.entries.filter(({ entry }) => (category === 'all' || entry.categories?.includes(category))
    && matchesPluginQuery(query, entry.id, entry.displayName, entry.description, entry.author, ...(entry.keywords ?? []))) ?? [];
  const mcp = snapshot?.mcp?.filter(preset => (category === 'all' || category === 'MCP')
    && matchesPluginQuery(query, preset.id, preset.name, preset.description[language], preset.group, preset.groupName, 'MCP')) ?? [];
  const paired = new Set<McpOfficialPreset>();
  const mcpCard = (preset: McpOfficialPreset, standalone: boolean) => <div key={`${preset.catalog}:${preset.id}`}
    className={standalone ? 'space-y-3 rounded-lg border border-border/60 p-3' : 'space-y-3 border-t border-border/60 p-3'}>
    <div className="space-y-1">
      {standalone ? <h2 className="typography-ui-label">{preset.name}</h2> : null}
      <p className="typography-meta text-muted-foreground">{preset.description[language]}</p>
      <p className="typography-micro text-muted-foreground">{['MCP', preset.groupName].filter(Boolean).join(' · ')}</p>
    </div>
    <McpMarketplaceAction preset={preset} busy={mcpBusy} install={installMcp} manage={manageMcp} reveal={preset.id === revealMcp} />
  </div>;
  return <div className="space-y-2">
    {snapshot?.sources.map(source => <div key={source.url} className="typography-micro text-muted-foreground">
      {source.error ? <p role="alert" className="text-[var(--status-warning)]">{source.displayName ?? source.url}: {source.error}</p> : null}
      {source.updatedAt ? <p>{source.displayName ?? source.url} · {t('settings.plugins.cached', { time: new Date(source.updatedAt).toLocaleString() })}</p> : null}
    </div>)}
    {entries.map(listing => {
      const companions = mcp.filter(preset => preset.plugin === listing.entry.id && listing.catalogs.includes(preset.catalog));
      companions.forEach(preset => paired.add(preset));
      const card = <DiscoveryCard key={listing.key} listing={listing}
        installed={listing.installed === true && installed.some(item => item.manifest.id === listing.entry.id)}
        busy={busy === `${listing.entry.source.kind}:${listing.entry.source.specifier}`} onPreview={onPreview} onManage={onManage} />;
      return companions.length ? <div key={listing.key} className="rounded-lg border border-border/60 [&>article]:border-0">{card}
        {companions.map(preset => mcpCard(preset, false))}</div> : card;
    })}
    {mcp.filter(preset => !paired.has(preset)).map(preset => mcpCard(preset, true))}
    {entries.length === 0 && mcp.length === 0 && !loading ? <p className="py-8 text-center typography-meta text-muted-foreground">{t(
      snapshot?.sources.some(source => source.enabled && (source.status === 'ready' || source.status === 'stale'))
        ? snapshot.entries.length || snapshot.mcp?.length ? 'settings.plugins.noResults' : 'settings.plugins.emptyDirectory'
        : snapshot?.sources.some(source => source.enabled && source.status === 'error') ? 'settings.plugins.directoryFailed' : 'settings.plugins.noCatalog'
    )}</p> : null}
  </div>;
}
