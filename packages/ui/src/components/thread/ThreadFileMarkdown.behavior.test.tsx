import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ThreadsAPI } from '@varin/application-client';
import { BotWorkspaceNavigationContext, type BotWorkspaceNavigation } from '@/workbenches/bot/botWorkspaceViews';
import { ThreadContent } from './ThreadContent';

const actions = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@/lib/agent-editor/navigation', () => ({ revealResourceInEditor: actions.open }));
vi.mock('@/components/chat/MarkdownRenderer', () => import('@/components/chat/MarkdownRendererImpl'));
vi.mock('@/components/chat/markdown/markdown-worker', () => ({ highlightCodeInWorker: async () => null }));
vi.mock('dompurify', () => ({ default: { isSupported: true, addHook() {}, sanitize: (html: string) => html } }));
vi.mock('@/lib/i18n', async original => ({ ...await original<object>(), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useEffectiveDirectory', () => ({ useEffectiveDirectory: () => '/unrelated' }));

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  for (const [name, value] of Object.entries({ document, window, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLAnchorElement: window.HTMLAnchorElement, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true })) vi.stubGlobal(name, value);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each(['bot', 'workbench'] as const)('opens a calendar report from its history in %s and handles a missing ledger in place', async (surface) => {
  const identity = { runtime: 'agent' as const, threadId: 'calendar-thread', branchId: 'calendar-branch' };
  const report = '/home/varin/workspaces/reports/日筛报告.md';
  const fileTarget = vi.fn<ThreadsAPI['fileTarget']>().mockResolvedValueOnce({
    kind: 'document', workspaceId: 'report-workspace', root: '/home/varin/workspaces/reports', resourceId: '日筛报告.md',
  }).mockResolvedValueOnce({ kind: 'unavailable', reason: 'missing_file' });
  const onFileOpened = vi.fn();
  const bot = { openFile: vi.fn() };
  await act(async () => root.render(<BotWorkspaceNavigationContext.Provider value={surface === 'bot' ? bot as unknown as BotWorkspaceNavigation : null}>
    <ThreadContent api={{ fileTarget, mediaRead: vi.fn() }} identity={identity} messageId="answer" onFileOpened={onFileOpened}
    holder={{ kind: 'family', ...identity, runId: 'calendar-run', anchor: 'history-cut', itemId: 'answer' }}
    parts={[{ kind: 'text', text: `[报告](${encodeURI(report)}#L2) · [台账](doi.csv) · [期刊](https://example.com/paper.md)` }]} />
  </BotWorkspaceNavigationContext.Provider>));
  const [reportLink, ledgerLink, website] = container.querySelectorAll('a');
  expect(reportLink?.hasAttribute('href')).toBe(false);
  expect(ledgerLink?.hasAttribute('href')).toBe(false);
  expect(website?.getAttribute('href')).toBe('https://example.com/paper.md');
  expect(fileTarget).not.toHaveBeenCalled();
  await act(async () => reportLink!.click());
  expect(fileTarget).toHaveBeenNthCalledWith(1, { ...identity, itemId: 'answer', path: report }, expect.any(AbortSignal));
  if (surface === 'bot') expect(bot.openFile).toHaveBeenCalledWith({ resourceOwner: { kind: 'local' }, workspaceId: 'report-workspace',
    root: '/home/varin/workspaces/reports' }, '日筛报告.md', { line: 2, column: undefined });
  else expect(actions.open).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'report-workspace', resourceId: '日筛报告.md', line: 2 }));
  expect(onFileOpened).toHaveBeenCalledOnce();
  await act(async () => ledgerLink!.click());
  expect(fileTarget).toHaveBeenNthCalledWith(2, { ...identity, itemId: 'answer', path: 'doi.csv' }, expect.any(AbortSignal));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('chat.files.missing_file');
  expect(surface === 'bot' ? bot.openFile : actions.open).toHaveBeenCalledOnce();
  expect(onFileOpened).toHaveBeenCalledOnce();
});
