import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ThreadsAPI } from '@varin/application-client';
import { GroupReplyContent } from './GroupReplyContent';

vi.mock('@/components/chat/MarkdownRenderer', () => {
  const Markdown = ({ content }: { content: string }) => <p>{content}</p>;
  return { MarkdownRenderer: Markdown, SimpleMarkdownRenderer: Markdown };
});
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/chunkLoadRecovery', () => ({ lazyWithChunkRecovery: () => () => <div data-object-view /> }));
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ children }: React.PropsWithChildren) => children, DialogContent: ({ children }: React.PropsWithChildren) => children, DialogTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2> }));
let container: HTMLElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
  const { document, window } = parseHTML('<html><body></body></html>');
  for (const [name, value] of Object.entries({ document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) vi.stubGlobal(name, value);
  container = document.createElement('main'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });
const block = (value: unknown) => '```varin-ui\n' + JSON.stringify(value) + '\n```\n';
const source = { runtime: 'agent' as const, threadId: 'group-private', branchId: 'reply-branch', runId: 'original-run' };
const onOpenWork = vi.fn();

it('keeps group controls local and renders all option bodies without executing actions or embeds', async () => {
  const content = block({ type: 'disclosure', label: 'Details', content: 'Evidence', action: { type: 'send', label: 'Send it' } })
    + block({ type: 'tabs', tabs: [{ label: 'A', content: 'First' }, { label: 'B', content: 'Second' }] })
    + block({ type: 'choice', label: 'Choose', options: [{ label: 'One', content: 'First proposal' }, { label: 'Two', content: 'Second proposal' }], action: { type: 'compose', label: 'Fill it' } })
    + block({ type: 'input', label: 'Hours' }) + block({ type: 'form', fields: [{ type: 'input', label: 'Budget' }] })
    + block({ type: 'embed', ref: 'ui:child@1' });
  await act(async () => root.render(<GroupReplyContent id="post" text={content.slice(0, 12)} streaming onOpenWork={onOpenWork} />));
  expect(container.textContent).not.toContain('{');
  await act(async () => root.render(<GroupReplyContent id="post" text={content} onOpenWork={onOpenWork} />));
  await act(async () => (container.querySelector('button[aria-expanded]') as HTMLElement).click());
  expect(container.querySelector('[aria-expanded="true"]')).toBeTruthy();
  await act(async () => (container.querySelectorAll('[role="tab"]')[1] as HTMLElement).click());
  expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe('B');
  expect(container.textContent).toContain('First proposal');
  expect(container.textContent).toContain('Second proposal');
  expect(container.querySelector('form,input,textarea,iframe,[data-conversation-ui-action]')).toBeNull();
  expect(container.textContent).not.toContain('varin-ui');
});

it('opens a file from an earlier turn of the publishing branch, including paginated history', async () => {
  const read = vi.fn().mockResolvedValueOnce({ items: [{ id: 'published', runId: source.runId }], nextCursor: null })
    .mockResolvedValueOnce({ items: [], nextCursor: 'older' }).mockResolvedValueOnce({
    items: [{ id: 'source-item', runId: 'prior-run', tool: { role: 'call', callId: 'call' } }], nextCursor: null,
  });
  const fileTarget = vi.fn().mockResolvedValue({ kind: 'document', root: '/project', workspaceId: 'original-workspace', resourceId: 'report.md' });
  const api = { family: { read }, fileTarget } as unknown as ThreadsAPI;
  await act(async () => root.render(<GroupReplyContent id="room-post" text={block({ type: 'object', ref: 'file:call/report.md' })} source={source} api={api} onOpenWork={onOpenWork} />));
  await act(async () => (container.querySelector('[data-native-object-ref] button') as HTMLElement).click());
  expect(read.mock.calls.map(([, params]) => [params.threadId, params.branchId, params.runId, params.query.beforeId, params.cursor])).toEqual([
    [source.threadId, source.branchId, source.runId, undefined, undefined],
    [source.threadId, source.branchId, undefined, 'published', undefined],
    [source.threadId, source.branchId, undefined, 'published', 'older'],
  ]);
  expect(fileTarget).toHaveBeenCalledWith({ runtime: 'agent', threadId: source.threadId, branchId: source.branchId, itemId: 'source-item', path: 'report.md' }, expect.any(AbortSignal));
  expect(container.querySelector('[data-object-view]')).toBeTruthy();
});
