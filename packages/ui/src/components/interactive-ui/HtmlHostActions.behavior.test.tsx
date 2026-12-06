import { getRuntimeEndpointGeneration, type ContentReference, type UiHostAction, type UiObservation } from '@varin/application-client';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { HtmlHostActions } from './HtmlHostActions';
import { registerUiSender, type UiComposeInput, type UiSendReceipt } from '@/lib/interactive-ui/compose';
import { uiSession, type UiSession } from '@/lib/interactive-ui/sessions';
import { threadComposerKey, threadHostKey } from '@/stores/useThreadStore';
const host = vi.hoisted(() => ({ generation: 1, select: vi.fn(), releaseSelection: vi.fn(), compose: vi.fn(), copy: vi.fn(), open: vi.fn(), reference: vi.fn(), add: vi.fn() }));
vi.mock('@varin/application-client', async original => ({ ...await original<typeof import('@varin/application-client')>(), getRuntimeEndpointGeneration: () => host.generation, createInteractiveUiHttpAPI: () => host }));
vi.mock('@/lib/interactive-ui/compose', async original => ({ ...await original<typeof import('@/lib/interactive-ui/compose')>(), composeUiResult: host.compose, beginUiComposeInsertion: () => ({ dispose: vi.fn() }) }));
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: host.copy }));
vi.mock('@/lib/interactive-ui/native-object-actions', () => ({ useNativeObjectActions: () => host }));
vi.mock('@/lib/agent-editor/attachments', () => ({ beginContentReferenceInsertion: (identity: unknown) => ({ add: (reference: unknown) => host.add(identity, reference), dispose: vi.fn() }) }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
let root: Root, container: HTMLElement, session: UiSession;
const capture = vi.fn<() => Promise<UiObservation>>(), unregister: (() => void)[] = [];
const observation = (ref: string): UiObservation => ({ ref, viewRef: 'ui-view:report', capturedAt: 'now', viewport: { width: 800, height: 600 }, state: { data: { total: 21 }, controls: {}, scroll: { x: 0, y: 0 } }, context: { total: 21 } });
beforeEach(() => {
  vi.clearAllMocks(); host.generation = 1;
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  for (const [name, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) vi.stubGlobal(name, value);
  container = document.querySelector('main')!; root = createRoot(container);
  session = uiSession('html-actions:' + crypto.randomUUID(), { runtime: 'agent', threadId: 'thread', branchId: 'branch' }, getRuntimeEndpointGeneration());
  capture.mockResolvedValue(observation('ui:report@2'));
  host.select.mockImplementation(async (_identity, observation, selected) => ({ ref: 'ui-selection:' + observation.ref, snapshotRef: 'ui-snapshot:' + observation.ref, viewRef: observation.viewRef, source: { ref: observation.ref }, title: 'Report', text: selected.text }));
  host.releaseSelection.mockResolvedValue({ released: true }); host.compose.mockResolvedValue({ status: 'filled', updated: false }); host.copy.mockResolvedValue({ ok: true });
});
afterEach(() => { act(() => root.unmount()); unregister.splice(0).forEach(dispose => dispose()); vi.unstubAllGlobals(); });
const render = async (...actions: UiHostAction[]) => { await act(async () => root.render(<HtmlHostActions actions={actions} session={session} capture={capture} />)); };
const actionButton = () => container.querySelector<HTMLButtonElement>('button:not([aria-expanded])');
const click = async () => { await act(async () => actionButton()!.click()); };
const status = () => container.querySelector('[role="status"]')?.textContent, alert = () => container.querySelector('[role="alert"]')?.textContent;
function conversation(identity = session.identity) {
  const submit = vi.fn<(input: UiComposeInput) => Promise<UiSendReceipt>>().mockResolvedValue({ status: 'sent', inputId: 'accepted' });
  unregister.push(registerUiSender(threadComposerKey(threadHostKey(), identity), input => submit(structuredClone(input))));
  return submit;
}
it('does not compose without a click, then inserts readable wording with its fixed source', async () => {
  await render({ key: 'fill', type: 'compose', label: 'Use result', text: 'Budget: 21' });
  expect(host.compose).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled(); await click();
  expect(host.compose).toHaveBeenCalledWith(expect.objectContaining({ text: 'Budget: 21', identity: session.identity, reference: expect.objectContaining({ source: expect.objectContaining({ revisionRef: 'ui:report@2', snapshotRef: 'ui-snapshot:ui:report@2' }) }) }));
  expect(host.select.mock.calls[0]?.[1].context).toBeUndefined();
});
it('retries the original conversation and snapshot after proposal changes and remount, then sends the new proposal once', async () => {
  const submit = conversation().mockRejectedValueOnce(new Error('Receipt lost')).mockResolvedValueOnce({ status: 'sent', inputId: 'original' }).mockResolvedValueOnce({ status: 'queued', inputId: 'new' });
  const other = conversation({ ...session.identity, branchId: 'other-branch' });
  const proposal = { key: 'continue', type: 'send', label: 'Continue', text: 'Original result' } as const;
  await render(proposal); expect(actionButton()?.textContent).toContain('ui.fragment.send'); expect(submit).not.toHaveBeenCalled(); await click();
  expect(alert()).toBe('Receipt lost'); expect(status()).toBeUndefined(); expect(host.releaseSelection).not.toHaveBeenCalled();
  const original = submit.mock.calls[0]?.[0];
  expect(original).toMatchObject({ identity: session.identity, host: session.host, sourceKey: expect.any(String), text: proposal.text, reference: { ref: 'ui-selection:ui:report@2', text: proposal.text, source: { kind: 'ui', thread: session.identity, viewRef: 'ui-view:report', revisionRef: 'ui:report@2', snapshotRef: 'ui-snapshot:ui:report@2' } } });
  const changed = { ...proposal, text: 'New result' };
  await render(changed); expect(container.querySelector('.conversation-ui-disclosure')?.textContent).toContain(proposal.text);
  await render({ key: proposal.key, type: 'open', label: 'New navigation', ref: 'thread:other' });
  expect(actionButton()?.textContent).toContain(proposal.label); expect(host.open).not.toHaveBeenCalled();
  await act(async () => root.render(null)); await render(); expect(actionButton()?.textContent).toContain(proposal.label);
  capture.mockResolvedValue(observation('ui:report@3')); await click(); expect(submit.mock.calls).toEqual([[original], [original]]); expect(capture).toHaveBeenCalledOnce();
  expect(host.releaseSelection.mock.calls).toEqual([[session.identity, 'ui-selection:ui:report@2']]); expect(actionButton()).toBeNull();
  await render(changed); await click();
  expect(submit.mock.calls[2]?.[0]).toMatchObject({ identity: session.identity, host: session.host, sourceKey: original?.sourceKey, text: changed.text, reference: { source: { revisionRef: 'ui:report@3', snapshotRef: 'ui-snapshot:ui:report@3' } } });
  expect(status()).toBe('ui.content.queued'); expect(actionButton()?.disabled).toBe(true);
  await click(); expect(submit).toHaveBeenCalledTimes(3); expect(other).not.toHaveBeenCalled(); expect(host.open).not.toHaveBeenCalled();
});
it('references a verified native object without pretending the enclosing HTML is its owner', async () => {
  const reference: ContentReference = { ref: 'object-selection:fixed', title: 'Task', source: { kind: 'object', thread: session.identity, objectRef: 'thread:child', capturedAt: 'now' } };
  host.reference.mockResolvedValue(reference); await render({ key: 'cite', type: 'reference', label: 'Cite task', ref: 'thread:child' }); await click();
  expect(host.reference).toHaveBeenCalledWith('thread:child'); expect(host.add).toHaveBeenCalledWith(session.identity, reference);
  expect(capture).not.toHaveBeenCalled(); expect(host.select).not.toHaveBeenCalled();
});
it('shows failed clipboard writes rather than claiming success', async () => {
  host.copy.mockResolvedValue({ ok: false, error: 'Clipboard unavailable' });
  await render({ key: 'copy', type: 'copy', label: 'Copy', text: 'Result' }); await click();
  expect(alert()).toBe('Clipboard unavailable'); expect(status()).toBeUndefined();
});
it('does not attach a prepared result to a replacement Host', async () => {
  host.reference.mockImplementationOnce(async () => { host.generation++; return { ref: 'object-selection:old', title: 'Old' }; });
  await render({ key: 'cite', type: 'reference', label: 'Cite task', ref: 'thread:child' }); await click();
  expect(host.add).not.toHaveBeenCalled(); expect(alert()).toBe('ui.content.actionsUnavailable');
});
