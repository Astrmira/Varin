import type { ExternalItem, ExternalNativeActivity } from '@varin/application-client';
import type { ParsedFileReference } from '@/components/chat/fileReferenceParser';
import { Icon } from '@/components/icon/Icon';
import { ChatPlanSteps } from '@/components/conversation/ChatPlanSteps';
import { ChildState } from '@/components/conversation/childPresentation';
import { useI18n } from '@/lib/i18n';

function filePath(uri: string) {
  try {
    const value = new URL(uri);
    if (value.protocol === 'file:' && (!value.hostname || value.hostname === 'localhost') && !value.search && !value.hash)
      return decodeURIComponent(value.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  } catch { /* The original identifier can still be displayed. */ }
}

export function externalObservedText(item: Pick<ExternalItem, 'blocks' | 'text'>) {
  let end = 0;
  const parts = [];
  for (const block of item.blocks ?? []) {
    if (block.kind === 'plan') return '';
    if (block.kind !== 'resource' || !block.textRange) continue;
    const { start, length } = block.textRange;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < end ||
        length <= 0 || start + length > item.text.length) continue;
    parts.push(item.text.slice(end, start));
    end = start + length;
  }
  return parts.length ? [...parts, item.text.slice(end)].join('') : item.text;
}

export function ExternalNativeActivityList({ entries }: { entries: readonly ExternalNativeActivity[] }) {
  const { t } = useI18n();
  const ids = new Set(entries.map(entry => entry.id));
  const children = new Map<string, ExternalNativeActivity[]>();
  const roots: ExternalNativeActivity[] = [];
  for (const entry of entries) {
    if (!entry.parentId || entry.parentId === entry.id || !ids.has(entry.parentId)) roots.push(entry);
    else {
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry);
      children.set(entry.parentId, siblings);
    }
  }
  const seen = new Set<string>();
  const render = (entry: ExternalNativeActivity): React.ReactNode => {
    if (seen.has(entry.id)) return null;
    seen.add(entry.id);
    const descendants = children.get(entry.id);
    const label = entry.label || entry.id;
    return <li key={entry.id} className="min-w-0 py-1.5">
      <div className="flex min-w-0 items-baseline gap-2 typography-meta">
        <Icon name={entry.kind === 'agent' ? 'robot' : 'list-check-2'} className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
        {entry.state === 'unknown' ? <span className="typography-micro text-muted-foreground">{t('external.activityUnknown')}</span>
          : <ChildState state={entry.state} />}
      </div>
      {entry.summary && <p className="mt-1 whitespace-pre-wrap break-words pl-5 typography-meta text-muted-foreground">{entry.summary}</p>}
      {descendants?.length ? <ul className="ml-2 mt-1 border-l border-border/60 pl-3">{descendants.map(render)}</ul> : null}
    </li>;
  };
  return <ul>{roots.map(render)}{entries.map(render)}</ul>;
}

export function ExternalObservedContent({ blocks, openFile }: {
  blocks: ExternalItem['blocks'];
  openFile?(file: ParsedFileReference): void;
}) {
  const { t } = useI18n();
  return blocks?.map((block, index) => {
    if (block.kind === 'activity') return <ExternalNativeActivityList key={index} entries={block.entries} />;
    if (block.kind === 'plan') return <div key={index} className="space-y-2">
      {block.explanation && <p className="whitespace-pre-wrap break-words typography-meta">{block.explanation}</p>}
      <ChatPlanSteps items={block.steps} />
    </div>;
    if (block.kind === 'terminal' || block.kind === 'command') {
      const id = block.kind === 'terminal' ? block.terminalId : block.commandId;
      return <div key={index} className="tool-process-receipt typography-micro text-muted-foreground">
        <code title={id} className="max-w-64 truncate">{id}</code>
        {block.kind === 'command' && block.exitCode !== undefined && <span>{t('chat.tools.exitCode', { code: block.exitCode })}</span>}
      </div>;
    }
    if (block.kind === 'resource') {
      const path = filePath(block.uri);
      const label = block.label || path || block.uri;
      return <div key={index} className="space-y-1 typography-meta">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="file" className="size-4 shrink-0 text-muted-foreground" />
          {path && openFile ? <button type="button" className="min-w-0 break-all text-left text-primary underline" title={path}
            onClick={() => openFile({ path })}>{label}</button> : <span className="min-w-0 break-all" title={block.uri}>{label}</span>}
          {block.mimeType && <span className="shrink-0 typography-micro text-muted-foreground">{block.mimeType}</span>}
        </div>
        {block.text && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{block.text}</pre>}
      </div>;
    }
    return null;
  });
}
