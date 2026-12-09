import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CODEX_PERMISSION_PROFILE_OPTION, CODEX_SERVICE_TIER_OPTION, ExternalAgentError, type ExternalAgentsAPI, type ExternalAgentSettings, type ExternalConversationSnapshot, type ExternalObservation, type ThreadsAPI } from '@varin/application-client';
import { ThreadDraftConversation } from './ThreadDraftConversation';
import ExternalSessionBrowser from './ExternalSessionBrowser';
import { ExternalModelControls, ExternalModeControls, ExternalChoiceValidation, ExternalOptionMenu, type ExternalComposerOptions } from './ExternalComposerControls';
import type { ExternalSessionChoice } from './externalSessionChoice';
import { MessageHandoff } from '@/components/conversation/messageHandoff';
import { sendThreadDraft } from '@/lib/agent-runtime/sendThreadDraft';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { useMessageQueueStore } from '@/stores/messageQueueStore';
import { insertDraftMarker, referenceMarkerObject, freezeDraftContentReferences } from '@/lib/agent-editor/contentReferences';
import { externalAgentEn } from '@/lib/i18n/messages/external-agents';
import { chatExperienceMessages } from '@/lib/i18n/messages/chat-experience';
import opencodeLogo from '@/assets/harness-logos/opencode.svg';

const f = vi.hoisted(() => ({ host: 1, listeners: new Set<() => void>(), api: undefined as ExternalAgentsAPI | undefined,
  composer: undefined as React.ComponentProps<typeof import('./ThreadComposer').ThreadComposer> | undefined,
  messages: undefined as Record<string, string> | undefined,
  historyViewport: undefined as { scroll: number; scrollLength: number } | undefined,
  settings: undefined as ExternalAgentSettings | undefined, refresh: vi.fn(async () => {}), select: vi.fn() }));
vi.mock('@varin/application-client', async original => ({
  ...await original<typeof import('@varin/application-client')>(),
  getRuntimeEndpointGeneration: () => f.host,
  subscribeRuntimeEndpointChanged: (listener: () => void) => { f.listeners.add(listener); return () => f.listeners.delete(listener); },
  createExternalAgentsHttpAPI: () => f.api,
  createModelConnectionsHttpAPI: () => ({ readSettings: async () => ({ global: {}, project: {} }) }),
}));
vi.mock('@/lib/i18n', async original => { const actual = await original<typeof import('@/lib/i18n')>(); const t = (key: string, values: Record<string, unknown> = {}) =>
  (f.messages?.[key] ?? (externalAgentEn as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_match, name) => String(values[name])); return { ...actual, useI18n: () => ({ t }) }; });
vi.mock('@/stores/useExternalAgentStore', () => ({ useExternalAgents: () => f.settings,
  useExternalAgentStore: Object.assign(() => null, { getState: () => ({ refresh: f.refresh, select: f.select, setSnapshot: () => {}, clearSnapshot: () => {} }) }) }));
vi.mock('@/stores/useThreadStore', async original => ({
  ...await original<typeof import('@/stores/useThreadStore')>(),
  threadHostKey: () => `host:${f.host}`,
}));
vi.mock('@/stores/useUIStore', () => ({ useUIStore: Object.assign((select: (state: object) => unknown) => select({ chatRenderMode: 'live', collapseCompletedWork: true, showReasoningTraces: true }), { getState: () => ({}) }) }));
vi.mock('@/stores/useInlineCommentDraftStore', () => ({ useInlineCommentDraftStore: (select: (state: object) => unknown) => select({ drafts: {} }) }));
vi.mock('@/lib/varinEvents', () => ({ subscribeVarinEvents: () => () => {} }));
vi.mock('@/lib/agent-editor/attachments', () => ({ subscribeEditorContextAttachments: () => () => {}, getEditorContextAttachmentsRevision: () => 0, listEditorContextAttachments: () => [] }));
vi.mock('@/lib/agent-editor/projection', () => ({ projectEditorContextAttachments: (text: string) => text }));
vi.mock('@/lib/messages/inlineComments', () => ({ appendInlineComments: (text: string) => text }));
vi.mock('@/lib/agent-runtime/sendThreadDraft', () => ({ sendThreadDraft: vi.fn() }));
vi.mock('@/hooks/usePrefersReducedMotion', () => ({ usePrefersReducedMotion: () => true, useMotionLevel: () => 'off' }));
vi.mock('@/components/motion/Departure', () => ({ Departure: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock('@/lib/motion/haptics', () => ({ tapHaptic: () => {} }));
vi.mock('./useThreadWorkFocus', () => ({ useThreadWorkFocus: () => 'general' }));
vi.mock('./useThreadMessagePreview', () => ({ useThreadMessagePreview: () => ({ message: null }) }));
vi.mock('./ThreadAgentControls', () => ({ ThreadAgentControls: () => null }));
vi.mock('./HarnessSelector', () => ({ HarnessSelector: ({ disabled, onChange }: { disabled?: boolean; onChange?(id: string): void }) => onChange
  ? <><button type="button" disabled={disabled} onClick={() => onChange('other')}>Choose another Agent</button><button type="button" disabled={disabled} onClick={() => onChange('third')}>Choose third Agent</button></> : <span>Harness</span> }));
vi.mock('./ThreadComposer', () => ({ ThreadComposer: (props: React.ComponentProps<typeof import('./ThreadComposer').ThreadComposer>) => { f.composer = props; const external = props.executor.kind === 'harness' ? props.executor.options : undefined; return <div>
  {props.agentControls}{props.executorSelector}{props.children}{props.connectionStatus}
  {external && <><ExternalModelControls options={external} /><ExternalModeControls options={external} /><ExternalChoiceValidation options={external} /></>}
  <textarea aria-label="Message" value={props.value} onFocus={() => external?.onInteract('focus')} onInput={event => { props.onChange(event.currentTarget.value); external?.onInteract('input'); }} />
  <button type="submit" disabled={props.sendDisabled}>Send</button>
  <button type="button" onClick={props.onWorkspace}>Workspace</button>
  {props.onStop && <button type="button" onClick={props.onStop}>Stop</button>}
</div>; } }));
vi.mock('./ThreadSourcePicker', () => ({ ThreadSourcePicker: ({ onDraftSelection }: { onDraftSelection(value: object): void }) =>
  <><button type="button" onClick={() => onDraftSelection({ path: '/project', resourceOwner: { kind: 'managed_host', hostId: 'source-host', connectionId: 'source-connection', endpointIdentity: 'source-endpoint' }, mode: 'live_root', contentMode: 'saved-files', captureScopes: [] })}>Choose source Host</button><button type="button" onClick={() => onDraftSelection({ path: '/other', resourceOwner: { kind: 'local' }, mode: 'live_root', contentMode: 'working', captureScopes: [] })}>Choose another folder</button></> }));
vi.mock('./WorkOverviewControl', () => ({ WorkOverviewControl: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock('@/components/conversation/ConversationScrollbar', () => ({ ConversationScrollbar: () => null }));
// This fixture supplies list metrics explicitly. The browser list owns measurement and anchoring.
vi.mock('@legendapp/list/react', () => ({ LegendList: ({ data, renderItem, ListHeaderComponent, ref, onLoad, onScroll }: {
  data: { id?: string; key?: string }[]; renderItem(props: { item: { id?: string; key?: string }; index: number }): React.ReactNode; ListHeaderComponent?: React.ReactNode;
  ref?: React.Ref<unknown>; onLoad?(): void;
  onScroll?(event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }): void;
}) => {
  React.useImperativeHandle(ref, () => ({
    getScrollableNode: () => null,
    getState: () => ({ data, ...f.historyViewport, contentLength: 2300, scroll: f.historyViewport?.scroll ?? 0,
      scrollLength: f.historyViewport?.scrollLength ?? 500, positionAtIndex: (index: number) => index * 100, sizeAtIndex: () => 100 }),
    scrollToEnd: async () => {}, scrollToOffset: async () => {}, scrollToIndex: async () => {},
  }), [data]);
  React.useLayoutEffect(() => { if (f.historyViewport) onLoad?.(); }, [onLoad]);
  return <div data-test-history-list="true" onScroll={() => onScroll?.({ nativeEvent: {
    contentOffset: { y: f.historyViewport?.scroll ?? 0 }, contentSize: { height: 2300 },
    layoutMeasurement: { height: f.historyViewport?.scrollLength ?? 500 },
  } })}>
    {ListHeaderComponent}{data.map((item, index) => <React.Fragment key={item.id ?? item.key}>{renderItem({ item, index })}</React.Fragment>)}
  </div>;
} }));
vi.mock('@/components/chat/DraftPresetChips', () => ({ DraftPresetChips: () => null }));
vi.mock('@/components/ui/VarinLogo', () => ({ VarinLogo: () => null }));
vi.mock('@/components/ui/button', () => ({ Button: ({ variant: _variant, size: _size, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => <button {...props} /> }));
vi.mock('@/components/ui/switch', () => ({ Switch: ({ 'aria-label': label, checked, disabled, onCheckedChange }: {
  'aria-label'?: string; checked: boolean; disabled?: boolean; onCheckedChange(checked: boolean): void;
}) => <button type="button" role="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onCheckedChange(!checked)} /> }));
vi.mock('@/components/icon/Icon', () => ({ Icon: () => null }));
// Exercise the actual effort labels and commits. This DOM fixture has no portal layout or GPU.
vi.mock('@base-ui/react/popover', () => ({ Popover: {
  Root: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  Trigger: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props}>{children}</button>,
  Portal: ({ children }: React.PropsWithChildren) => children,
  Positioner: ({ children }: React.PropsWithChildren) => children,
  Popup: ({ children }: React.PropsWithChildren) => <div role="dialog">{children}</div>,
} }));
vi.mock('./thinking-track', async load => ({ ...await load<typeof import('./thinking-track')>(), mountThinkingTrack: () => ({
  setMotion() {}, settle() {}, dispose() {},
}) }));
vi.mock('@/components/ui', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/ui/dropdown-menu', () => {
  const choose = React.createContext<(value: string) => void>(() => {});
  return {
    DropdownMenu: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
    DropdownMenuTrigger: ({ children }: React.PropsWithChildren) => children,
    DropdownMenuContent: ({ children }: React.PropsWithChildren) => <div role="menu">{children}</div>,
    DropdownMenuItem: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
    DropdownMenuLabel: ({ children }: React.PropsWithChildren) => <p>{children}</p>,
    DropdownMenuRadioGroup: ({ children, onValueChange }: React.PropsWithChildren<{ onValueChange(value: string): void }>) =>
      <choose.Provider value={onValueChange}>{children}</choose.Provider>,
    DropdownMenuRadioItem: ({ value, children }: React.PropsWithChildren<{ value: string }>) => {
      const select = React.useContext(choose);
      return <button type="button" onClick={() => select(value)}>{children}</button>;
    },
  };
});
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ open, children }: React.PropsWithChildren<{ open: boolean }>) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>, DialogHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DialogTitle: ({ children }: React.PropsWithChildren) => <div>{children}</div>, DialogDescription: ({ children }: React.PropsWithChildren) => <p>{children}</p> }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/conversation/ChatThinkingBlock', () => ({ ChatThinkingBlock: () => null }));
vi.mock('@/components/conversation/ChatAgentMessageBubble', () => ({ ChatAgentMessageBubble: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock('@/components/conversation/ActiveEditorSuggestion', () => ({ ActiveEditorSuggestion: () => null }));
vi.mock('@/components/workbench/EditorContextAttachmentChips', () => ({ EditorContextAttachmentChips: () => null }));
vi.mock('@/components/chat/composer/ImageAttachmentStrip', () => ({ ImageAttachmentStrip: () => null }));
vi.mock('@/lib/openFileInMainEditor', () => ({ openFileInMainEditor: () => false }));

const capabilities = () => ({ resume: true, images: true, files: 'resource_links' as const, steering: false,
  models: [{ id: 'first', name: 'First model', thinkingLevels: ['low', 'high'] }, { id: 'second', name: 'Second model' }],
  current: { model: 'first', thinking: 'low', mode: 'ask' }, modes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }],
  configOptions: [{ id: 'verbosity', name: 'Verbosity', currentValue: 'short', options: [{ value: 'short', name: 'Short' }, { value: 'long', name: 'Long' }] }],
  commands: [{ name: 'plan', description: 'Prepare a plan', inputHint: 'task' }],
});
function snapshot(id = 'prepared'): ExternalConversationSnapshot {
  return { observationEpoch: 'epoch', observationRevision: 1, conversation: { id, configurationId: 'agent', harness: 'acp', title: 'Agent', cwd: '/project',
    revision: 1, createdAt: 1, updatedAt: 1, archived: false, pinned: false, deleted: false }, turns: [], items: [], connected: false, interactions: [] };
}
function fixture() {
  const views = new Map<string, ExternalConversationSnapshot>([['prepared', snapshot()]]);
  let listener: ((event: ExternalObservation) => void) | undefined;
  const api = {
    settings: vi.fn<ExternalAgentsAPI['settings']>(async () => structuredClone(f.settings!)),
    create: vi.fn<ExternalAgentsAPI['create']>(async () => structuredClone(views.get('prepared')!.conversation)),
    connect: vi.fn<ExternalAgentsAPI['connect']>(async id => { const view = views.get(id)!; view.connected = true; view.capabilities = capabilities(); view.observationRevision++; return capabilities(); }),
    authenticate: vi.fn<ExternalAgentsAPI['authenticate']>(async id => { const view = views.get(id)!; view.connected = true; view.capabilities = capabilities(); view.observationRevision++; return capabilities(); }),
    read: vi.fn<ExternalAgentsAPI['read']>(async id => structuredClone(views.get(id)!)),
    discardDraft: vi.fn<ExternalAgentsAPI['discardDraft']>(async () => {}),
    disconnect: vi.fn<ExternalAgentsAPI['disconnect']>(async id => { views.get(id)!.connected = false; views.get(id)!.capabilities = undefined; }),
    observe: vi.fn<ExternalAgentsAPI['observe']>(async (_id, next) => { listener = next; }),
  };
  f.api = api as unknown as ExternalAgentsAPI;
  return { api, views, emit: async () => { await act(async () => listener?.({ epoch: 'epoch', revision: 99, kind: 'refresh' })); } };
}
let root: Root, container: HTMLDivElement, handoff: MessageHandoff;
const nativeApi = {
  listModels: async () => [],
  sources: { list: async () => ({ targets: [], unavailable: [] }) },
} as unknown as ThreadsAPI;
beforeEach(() => {
  vi.clearAllMocks(); f.host++; useThreadDraftStore.setState({ drafts: {} });
  f.historyViewport = undefined; f.messages = undefined;
  useMessageQueueStore.setState({ followUpBehavior: 'queue' });
  f.settings = { revision: 1, defaultAgent: null, agents: [
    { id: 'agent', name: 'Agent', harness: 'acp', enabled: true, command: 'agent', args: [] },
    { id: 'other', name: 'Other', harness: 'acp', enabled: true, command: 'other', args: [] },
  ] };
  const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
  vi.stubGlobal('document', document); vi.stubGlobal('window', window); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('getComputedStyle', () => ({ lineHeight: '20px', fontSize: '14px' }));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 1));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container); handoff = new MessageHandoff();
  useThreadDraftStore.getState().patch('draft', { harnessId: 'agent', workspacePath: '/project', text: 'Original question' });
});
afterEach(() => { act(() => root.unmount()); handoff.dispose(); container.remove(); vi.unstubAllGlobals(); });
const renderDraft = () => act(async () => root.render(<ThreadDraftConversation api={nativeApi} draftKey="draft" handoff={handoff} />));
const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const focusComposer = () => act(async () => { if (f.composer?.executor.kind === 'harness') f.composer.executor.options.onInteract('focus'); });
const choose = (label: string, value: string) => act(async () => {
  const control = ['Model', 'chat.context.thinking', 'Verbosity'].includes(label) ? 'Model and thinking'
    : label === 'Codex permissions' ? 'Permissions' : label;
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${control}"]`)!;
  const menu = trigger.parentElement!.querySelector('[role="menu"], [role="dialog"]')!;
  const text = ({ first: 'First model', second: 'Second model', 'value:long': 'Long' } as Record<string, string>)[value] ?? value;
  [...menu.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.toLowerCase() === text.toLowerCase() || node.textContent === 'settings.agents.thinking.' + value)!.click();
});
const submit = () => act(async () => container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));

it('scans on request, selects by row, and shows weighted batch progress while stopping', async () => {
  const { api } = fixture();
  const scan = vi.fn<ExternalAgentsAPI['scanNativeSessions']>(async () => ({ unavailableCount: 1, sessions: [
    { reference: 'first', title: 'First session', cwd: '/project', state: 'idle', recordBytes: 800 },
    { reference: 'second', title: 'Second session', cwd: '/project', state: 'idle', recordBytes: 100, previouslyDeleted: true },
    { reference: 'third', title: 'Third session', cwd: '/project', state: 'idle', recordBytes: 100 },
  ] }));
  const adopt = vi.fn<ExternalAgentsAPI['joinNativeSessions']>(async ({ sessions }, report) => {
    for (const session of sessions) report({ kind: 'result', receipt: { key: session.key, id: session.reference, adoptionStatus: 'added' } });
  });
  let reading!: () => void;
  let reportFirst!: () => void;
  let finishSecond!: () => void;
  adopt.mockImplementationOnce(({ sessions }, report) => new Promise(resolve => {
    report({ kind: 'ready' });
    reading = () => report({ kind: 'progress', key: sessions[0]!.key, stage: { step: 'read', fraction: .5 } });
    reportFirst = () => {
      report({ kind: 'result', receipt: { key: sessions[0]!.key, error: 'Native read failed' } });
      report({ kind: 'progress', key: sessions[1]!.key, stage: { step: 'write' } });
    };
    finishSecond = () => {
      report({ kind: 'result', receipt: { key: sessions[1]!.key, id: 'second', adoptionStatus: 'added' } });
      report({ kind: 'done' });
      resolve();
    };
  }));
  const stop = vi.fn<ExternalAgentsAPI['stopJoiningNativeSessions']>(async () => {});
  Object.assign(api, { scanNativeSessions: scan, joinNativeSessions: adopt, stopJoiningNativeSessions: stop });
  await act(async () => root.render(<ExternalSessionBrowser open selection={{ configurationId: 'agent' }} onOpenChange={() => {}} />));
  expect(scan).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="Search title or directory"]')?.hasAttribute('disabled')).toBe(true);
  await click('Scan');
  expect(scan.mock.calls.map(([selection]) => selection.configurationId)).toEqual(['agent']);
  expect(api.settings.mock.calls.map(call => call[2])).toEqual([true]);
  for (const title of ['First session', 'Second session', 'Third session']) {
    const label = container.querySelector<HTMLElement>(`[title="${title}"]`)!;
    await act(async () => { label.click(); });
  }
  await click('Add selected');
  expect(adopt).not.toHaveBeenCalled();
  await click('Add again');
  const progress = () => container.querySelector('[role="progressbar"]');
  expect(progress()?.getAttribute('aria-valuemax')).toBe('100');
  expect(progress()?.getAttribute('aria-valuenow')).toBe('0');
  await act(async () => reading());
  expect(progress()?.getAttribute('aria-valuenow')).toBe('36');
  await act(async () => reportFirst());
  expect(progress()?.getAttribute('aria-valuenow')).toBe('89');
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Second session');
  expect(adopt).toHaveBeenCalledOnce();
  const requests = adopt.mock.calls[0]![0].sessions;
  expect(requests.map(request => [request.reference, request.rejoinDeleted])).toEqual([['first', undefined], ['second', true], ['third', undefined]]);
  await click('Stop');
  expect(stop).toHaveBeenCalledWith(adopt.mock.calls[0]![0].batchId, expect.any(AbortSignal));
  await act(async () => finishSecond());
  expect(progress()).toBeNull();
  expect(container.textContent).toContain('1 added · 1 failed · 1 skipped');
  await click('Add selected');
  expect(adopt.mock.calls[1]![0].sessions).toEqual([requests[0], requests[2]]);
  expect(api.connect).not.toHaveBeenCalled();
  expect(f.select).not.toHaveBeenCalled();
});

it('retains the durable ID on connection failure and cleans an empty binding before switching backends with a new create key', async () => {
  const { api } = fixture(); api.connect.mockRejectedValueOnce(new Error('Protocol handshake failed'));
  await renderDraft(); await focusComposer();
  const originalKey = api.create.mock.calls[0]![0].key;
  expect(container.textContent).toContain('Protocol handshake failed'); expect(useThreadDraftStore.getState().drafts.draft!.externalConversationId).toBe('prepared');
  await focusComposer(); expect(api.create).toHaveBeenCalledOnce(); expect(api.connect).toHaveBeenCalledTimes(2);
  await click('Choose another Agent');
  expect(api.discardDraft).toHaveBeenCalledWith('prepared');
  expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ harnessId: 'other', text: 'Original question', externalConversationId: 'prepared' });
  await focusComposer(); expect(api.create.mock.calls[1]![0]).toMatchObject({ configurationId: 'other', cwd: '/project' });
  expect(api.create.mock.calls[1]![0].key).not.toBe(originalKey); expect(sendThreadDraft).not.toHaveBeenCalled();
});

it('preserves an uncertain create key on retry and does not lose the old backend if cleanup fails', async () => {
  const { api } = fixture(); api.create.mockRejectedValueOnce(new Error('Reply lost'));
  await renderDraft(); await focusComposer(); await focusComposer();
  expect(api.create.mock.calls[0]![0].key).toBe(api.create.mock.calls[1]![0].key);
  api.discardDraft.mockRejectedValueOnce(new Error('Connection could not stop'));
  await click('Choose another Agent');
  expect(container.textContent).toContain('Connection could not stop');
  expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ harnessId: 'agent', externalConversationId: 'prepared' });
});

it('cleans a prepared binding before changing its folder and ignores a late create after a Host change', async () => {
  const { api } = fixture(); await renderDraft(); await focusComposer(); await click('Workspace'); await click('Choose another folder');
  expect(api.discardDraft).toHaveBeenCalledWith('prepared'); expect(useThreadDraftStore.getState().drafts.draft!.workspacePath).toBe('/other');
  let finish!: () => void; api.create.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(snapshot('old-host').conversation); }));
  await focusComposer();
  await act(async () => { f.host++; f.listeners.forEach(listener => listener()); });
  await act(async () => finish());
  expect(useThreadDraftStore.getState().drafts.draft!.externalConversationId).toBeUndefined(); expect(api.connect).toHaveBeenCalledTimes(1); expect(sendThreadDraft).not.toHaveBeenCalled();
  expect(button('Reconnect').disabled).toBe(false);
});

it('renders explicit authentication methods, retries failures, and never executes terminal login or sends a model request', async () => {
  const { api } = fixture(); api.connect.mockRejectedValueOnce(new ExternalAgentError('auth_required', 'Sign in first', 401, { authentication: {
    guidance: 'Choose your account', methods: [{ id: 'browser', name: 'Sign in with browser', type: 'agent' }, { id: 'cli', name: 'Terminal account', type: 'terminal', command: 'agent', args: ['login', '--profile', 'work'] }],
  } }));
  await renderDraft(); await focusComposer();
  expect(JSON.parse(container.querySelector('pre')!.textContent!)).toEqual(['agent', 'login', '--profile', 'work']); expect(container.textContent).toContain('argv data, not a shell command'); expect(container.textContent).toContain('Varin does not run it');
  expect(api.authenticate).not.toHaveBeenCalled(); expect(sendThreadDraft).not.toHaveBeenCalled();
  api.authenticate.mockRejectedValueOnce(new ExternalAgentError('auth_required', 'Account still unavailable', 401, { authentication: { methods: [{ id: 'browser', name: 'Sign in with browser', type: 'agent' }] } }));
  await click('Sign in with browser'); expect(container.textContent).toContain('Account still unavailable');
  await click('Sign in with browser');
  expect(api.authenticate.mock.calls).toEqual([['prepared', 'browser'], ['prepared', 'browser']]); expect(api.create).toHaveBeenCalledOnce(); expect(sendThreadDraft).not.toHaveBeenCalled(); expect(button('Send').disabled).toBe(false);
});

it('separates current from next choices, clears hidden effort and does not duplicate backend commands', async () => {
  fixture(); let chosen: ExternalSessionChoice = { thinking: 'high' };
  const base = capabilities();
  const value = { ...base, modelsError: 'Catalog unavailable',
    current: { ...base.current, model: 'gpt-6.2-sol' },
    models: [{ ...base.models[0]!, id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }, { id: 'second', name: 'Claude Sonnet' }] };
  function Controls() {
    const [choice, setChoice] = React.useState(chosen); chosen = choice;
    const options: ExternalComposerOptions = { capabilities: value, source: 'live', choice, onChange: setChoice, onInteract: () => {} };
    return <><ExternalModelControls options={options} /><ExternalModeControls options={options} /><ExternalChoiceValidation options={options} /></>;
  }
  await act(async () => root.render(<Controls />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Catalog unavailable');
  expect(container.querySelector('button[aria-label="Model and thinking"] [data-model-brand="openai"]')).not.toBeNull();
  await choose('Model', 'Claude Sonnet');
  expect(container.querySelector('button[aria-label="Model and thinking"] [data-model-brand="anthropic"]')).not.toBeNull();
  expect(chosen.thinking).toBeUndefined(); expect(container.querySelector('[role="slider"]')).toBeNull();
  expect(button('Restore session settings').disabled).toBe(false);
  expect(button('/plan')).toBeUndefined();
});

it('localizes Codex service tiers while submitting their original values', async () => {
  f.messages = chatExperienceMessages('zh-CN');
  const base = capabilities();
  const onChange = vi.fn();
  const options: ExternalComposerOptions = {
    capabilities: { ...base, models: [{
      ...base.models[0]!, configOptions: [{ id: CODEX_SERVICE_TIER_OPTION, type: 'select', name: 'Service tier',
        category: 'model_config', currentValue: 'default',
        options: [{ value: 'default', name: 'Standard' }, { value: 'priority', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' }, { value: 'flex', name: 'Flex' }] }],
    }] }, choice: {}, onChange, onInteract: () => {},
  };
  await act(async () => root.render(<ExternalModelControls options={options} />));
  const tiers = container.querySelector('[role="group"][aria-label="服务档位"]')!;
  expect([...tiers.querySelectorAll('button')].map(item => item.textContent)).toEqual(['标准', '快速', '极速', 'Flex']);
  await click('快速');
  expect(onChange).toHaveBeenCalledWith({ config: { [CODEX_SERVICE_TIER_OPTION]: 'priority' } });
});

it('cancels preparation through the Host, keeps its binding, and can retry without creating another session', async () => {
  const { api } = fixture(); let reject!: (error: Error) => void;
  api.connect.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  api.disconnect.mockImplementationOnce(async () => { reject(new Error('Connection cancelled')); });
  await renderDraft(); await focusComposer(); expect(button('Cancel connection').disabled).toBe(false);
  await act(async () => { button('Cancel connection').click(); button('Cancel connection').click(); });
  expect(api.disconnect).toHaveBeenCalledExactlyOnceWith('prepared'); expect(api.discardDraft).not.toHaveBeenCalled();
  expect(useThreadDraftStore.getState().drafts.draft!.externalConversationId).toBe('prepared');
  expect(container.textContent).not.toContain('Connection cancelled'); expect(button('Reconnect').disabled).toBe(false);
  await focusComposer(); expect(api.create).toHaveBeenCalledOnce(); expect(api.connect).toHaveBeenCalledTimes(2); expect(sendThreadDraft).not.toHaveBeenCalled();
});

it('retains a cancelling connection and offers retry when disconnect fails instead of treating HTTP completion as stop', async () => {
  const { api } = fixture(); let reject!: (error: Error) => void;
  api.connect.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  api.disconnect.mockRejectedValueOnce(new Error('Process still stopping'));
  await renderDraft(); await focusComposer(); await click('Cancel connection');
  expect(container.textContent).toContain('Process still stopping'); expect(button('Cancel connection').disabled).toBe(false);
  expect(useThreadDraftStore.getState().drafts.draft!.externalConversationId).toBe('prepared'); expect(api.discardDraft).not.toHaveBeenCalled();
  api.disconnect.mockImplementationOnce(async () => { reject(new Error('Cancelled')); });
  await click('Cancel connection'); expect(button('Reconnect').disabled).toBe(false);
});

it('does not let a stale initial read overwrite the result of explicit preparation', async () => {
  const { api } = fixture(); let initial!: (value: ExternalConversationSnapshot) => void;
  api.read.mockImplementationOnce(() => new Promise(resolve => { initial = resolve; }));
  useThreadDraftStore.getState().patch('draft', { externalConversationHost: f.host, externalPreparationKey: 'original', externalConversationId: 'prepared' });
  await renderDraft(); await focusComposer(); expect(button('Send').disabled).toBe(false);
  await act(async () => initial(snapshot()));
  expect(button('Send').disabled).toBe(false); expect(container.querySelector('button[aria-label="Model and thinking"]')?.getAttribute('title')).toContain('First model');
});

it('keeps an explicit model rejection and the draft intact rather than silently falling back to another model', async () => {
  const { api } = fixture(); await renderDraft(); await focusComposer(); await choose('Model', 'second');
  vi.mocked(sendThreadDraft).mockRejectedValueOnce(new ExternalAgentError('invalid_model', 'Model was withdrawn', 400));
  await submit();
  expect(container.textContent).toContain('Model was withdrawn'); expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ text: 'Original question', externalModels: { agent: 'second' } });
  expect(useThreadDraftStore.getState().drafts.draft.externalInput).toBeUndefined();
  expect(sendThreadDraft).toHaveBeenCalledOnce();
  expect(vi.mocked(sendThreadDraft).mock.calls[0]![2].harness?.options).toMatchObject({ model: 'second' });
  expect(vi.mocked(sendThreadDraft).mock.calls[0]![2].harness?.options.thinking).toBeUndefined();
  expect(sendThreadDraft).toHaveBeenCalledOnce(); expect(f.select).not.toHaveBeenCalled();
});

it('ignores an authentication completion after the execution Host is replaced', async () => {
  const { api } = fixture(); api.connect.mockRejectedValueOnce(new ExternalAgentError('auth_required', 'Authenticate', 401, { authentication: { methods: [{ id: 'login', name: 'Sign in', type: 'agent' }] } }));
  let finish!: () => void; api.authenticate.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(capabilities()); }));
  await renderDraft(); await focusComposer(); await click('Sign in');
  await act(async () => { f.host++; f.listeners.forEach(listener => listener()); });
  await act(async () => finish());
  expect(sendThreadDraft).not.toHaveBeenCalled(); expect(container.querySelector('button[aria-label="Model and thinking"]')?.getAttribute('title') ?? '').not.toContain('First model');
});

it('retries failed model discovery through the existing connection without preparing another binding or sending input', async () => {
  const { api, views } = fixture();
  api.connect.mockImplementationOnce(async id => {
    const view = views.get(id)!; view.connected = true; view.capabilities = { ...capabilities(), models: [], modelsRefresh: true, modelsError: 'Model list request failed' };
    return view.capabilities!;
  });
  await renderDraft(); await focusComposer();
  expect(container.textContent).toContain('Model list request failed'); expect(button('Send').disabled).toBe(false);
  expect(container.querySelector('input[aria-label="Model"]')).toBeNull();
  await click('Retry model discovery');
  expect(api.connect.mock.calls.map(call => call[0])).toEqual(['prepared', 'prepared']); expect(api.create).toHaveBeenCalledOnce(); expect(sendThreadDraft).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain('Model list request failed'); expect(container.querySelector('button[aria-label="Model and thinking"]')?.getAttribute('title')).toContain('First model');
});

it('recovers a lost cleanup response by retrying the same draft retirement', async () => {
  const { api } = fixture(); await renderDraft(); await focusComposer();
  api.discardDraft.mockRejectedValueOnce(new Error('Delete response lost'));
  await click('Choose another Agent'); expect(useThreadDraftStore.getState().drafts.draft!.harnessId).toBe('agent');
  await click('Choose another Agent');
  expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ harnessId: 'other', externalConversationId: 'prepared' });
  expect(api.discardDraft.mock.calls).toEqual([['prepared'], ['prepared']]);
});

it('does not reuse the current model’s session effort menu or retained effort for an alternate model with unknown levels', async () => {
  const { api, views } = fixture();
  api.connect.mockImplementationOnce(async id => {
    const view = views.get(id)!; view.connected = true;
    view.capabilities = { ...capabilities(), configOptions: [
      { id: 'session-effort', name: 'Session effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      ...capabilities().configOptions,
    ] };
    return view.capabilities!;
  });
  await renderDraft(); await focusComposer(); await choose('Model', 'first'); await choose('chat.context.thinking', 'low');
  await choose('Model', 'second');
  expect(container.querySelector('button[aria-label="chat.context.thinking"]')).toBeNull();
  expect(container.querySelector('button[aria-label="Session effort"]')).toBeNull();
  // A retained older draft must be normalized as well as a fresh model-picker change.
  await act(async () => useThreadDraftStore.getState().patch('draft', { externalOptions: { agent: { thinking: 'low', config: { 'session-effort': 'low', verbosity: 'long' } } } }));
  expect(useThreadDraftStore.getState().drafts.draft!.externalOptions!.agent).toEqual({ thinking: undefined, config: { verbosity: 'long' } });
  await submit();
  const options = vi.mocked(sendThreadDraft).mock.calls[0]![2].harness?.options;
  expect(options).toMatchObject({ model: 'second', config: { verbosity: 'long' } });
  expect(options?.thinking).toBeUndefined();
  expect(options?.config).not.toHaveProperty('session-effort');
});


it('does not promise a live model retry for a connection-scoped SDK catalog', async () => {
  fixture(); const retry = vi.fn();
  await act(async () => root.render(<ExternalOptionMenu kind="model" options={{ capabilities: { ...capabilities(), modelsError: 'SDK catalog unavailable' },
    choice: {}, onChange: () => {}, onInteract: () => {}, onRetryModels: retry }} />));
  expect(container.textContent).toContain('SDK catalog unavailable');
  expect(container.textContent).not.toContain('Retry model discovery');
  expect(retry).not.toHaveBeenCalled();
});


it('preserves external binary selections on preparation failure and retries without sending a partial input', async () => {
  const { api } = fixture();
  vi.mocked(sendThreadDraft).mockRejectedValueOnce(new Error('model.bin: remote owner unavailable'));
  await renderDraft(); await focusComposer();
  await act(async () => useThreadDraftStore.getState().patch('draft', { text: '' }));
  const file = new File([new Uint8Array([0, 255, 7])], 'model.bin');
  await act(async () => {
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!;
    Object.defineProperty(picker, 'files', { value: [file] }); picker.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  expect(button('Send').disabled).toBe(false);
  await submit();
  expect(sendThreadDraft).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('model.bin: remote owner unavailable');
  const original = vi.mocked(sendThreadDraft).mock.calls[0]![2].files[0];
  await submit();
  expect(vi.mocked(sendThreadDraft).mock.calls[1]![2].files[0]).toEqual(original);
  expect(vi.mocked(sendThreadDraft).mock.calls[1]![2]).toMatchObject({ text: '', harness: { draftId: 'prepared' } });
  expect(sendThreadDraft).toHaveBeenCalledTimes(2);
});

it('does not connect on opening a default external draft and first send awaits one preparation', async () => {
  const { api } = fixture();
  f.settings!.defaultAgent = 'agent';
  useThreadDraftStore.getState().patch('draft', { harnessId: undefined });
  await renderDraft(); expect(api.create).not.toHaveBeenCalled(); expect(api.connect).not.toHaveBeenCalled();
  let finish!: () => void;
  const original = api.connect.getMockImplementation()!;
  api.connect.mockImplementationOnce(id => new Promise(resolve => { finish = () => { void original(id).then(resolve); }; }));
  await focusComposer(); await submit(); await submit();
  expect(api.create).toHaveBeenCalledOnce(); expect(api.connect).toHaveBeenCalledOnce(); expect(sendThreadDraft).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(sendThreadDraft).toHaveBeenCalledExactlyOnceWith(nativeApi, 'draft', expect.objectContaining({ text: 'Original question', harness: { draftId: 'prepared', options: {} } }));
});

it('uses cached choices before connection and validates only the live directory', async () => {
  const { api, views } = fixture();
  f.settings!.capabilityCache = { agent: { capabilities: capabilities(), cachedAt: 1 } };
  await renderDraft(); expect(api.connect).not.toHaveBeenCalled();
  expect(container.querySelector('button[aria-label="Model and thinking"]')?.getAttribute('title')).toContain('First model');
  await choose('Model', 'second');
  expect(useThreadDraftStore.getState().drafts.draft.externalModels?.agent).toBe('second');
  api.connect.mockImplementationOnce(async id => { const view = views.get(id)!; view.connected = true; view.capabilities = { ...capabilities(), models: [capabilities().models[0]!] }; return view.capabilities!; });
  await focusComposer();
  expect(useThreadDraftStore.getState().drafts.draft.externalModels?.agent).toBe('');
  expect(container.textContent).toContain('An option is no longer available');
  expect(sendThreadDraft).not.toHaveBeenCalled();
});

it('applies configured defaults once per new draft and does not learn the last choice', async () => {
  fixture(); f.settings!.agents[0]!.defaults = { model: 'first', thinking: 'high', mode: 'auto' };
  await renderDraft();
  expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ externalModels: { agent: 'first' }, externalOptions: { agent: { thinking: 'high', mode: 'auto' } } });
  await focusComposer(); await choose('Model', 'second');
  await act(async () => { useThreadDraftStore.getState().remove('draft'); useThreadDraftStore.getState().patch('draft', { harnessId: 'agent', workspacePath: '/project' }); });
  expect(useThreadDraftStore.getState().drafts.draft.externalModels?.agent).toBe('first');
  expect(f.settings!.agents[0]!.defaults).toEqual({ model: 'first', thinking: 'high', mode: 'auto' });
});

it('cancels while durable creation is unresolved without connecting or losing its identity', async () => {
  const { api } = fixture(); let finish!: () => void;
  api.create.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(snapshot().conversation); }));
  await renderDraft(); await focusComposer(); await click('Cancel connection');
  expect(api.disconnect).not.toHaveBeenCalled(); expect(api.connect).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(api.disconnect).toHaveBeenCalledExactlyOnceWith('prepared'); expect(api.connect).not.toHaveBeenCalled();
  expect(useThreadDraftStore.getState().drafts.draft.externalConversationId).toBe('prepared');
  await focusComposer(); expect(api.create).toHaveBeenCalledOnce(); expect(api.connect).toHaveBeenCalledOnce();
});

it('switches away during unresolved creation only after cancelling and confirming the empty binding', async () => {
  const { api } = fixture(); let finish!: () => void;
  api.create.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(snapshot().conversation); }));
  await renderDraft(); await focusComposer(); await click('Choose another Agent');
  expect(useThreadDraftStore.getState().drafts.draft.harnessId).toBe('agent');
  expect(api.discardDraft).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(api.disconnect).toHaveBeenCalledExactlyOnceWith('prepared');
  expect(api.discardDraft).toHaveBeenCalledExactlyOnceWith('prepared');
  expect(api.create).toHaveBeenCalledTimes(2); expect(api.create.mock.calls[1]![0].configurationId).toBe('other');
  expect(api.connect).toHaveBeenCalledOnce(); expect(sendThreadDraft).not.toHaveBeenCalled();
});

it('keeps explicit model and effort overrides when discovery fails and sends the original choice', async () => {
  const { api, views } = fixture();
  f.settings!.agents[0]!.defaults = { model: 'first', thinking: 'high' };
  api.connect.mockImplementationOnce(async id => { const view = views.get(id)!; view.connected = true; view.capabilities = { ...capabilities(), models: [], modelsError: 'Discovery failed' }; return view.capabilities!; });
  await renderDraft(); await focusComposer();
  expect(useThreadDraftStore.getState().drafts.draft.externalOptions?.agent?.thinking).toBe('high');
  await submit(); expect(vi.mocked(sendThreadDraft).mock.calls[0]![2].harness?.options).toMatchObject({ model: 'first', thinking: 'high' });
});

it('gates image and file attachment routes by live or cached capabilities', async () => {
  fixture(); f.settings!.capabilityCache = { agent: { capabilities: { ...capabilities(), images: false, files: undefined }, cachedAt: 1 } };
  await renderDraft(); expect(f.composer?.imageDisabled).toBe(true);
  await act(async () => f.composer?.onFiles([new File(['test'], 'a.txt')]));
  expect(useThreadDraftStore.getState().drafts.draft.files).toBeUndefined();
  expect(container.textContent).toContain('This Agent does not support files.');
});

it('boolean options toggle in one click and can return to session inheritance', async () => {
  fixture(); let choice: ExternalSessionChoice = {};
  function Controls() {
    const [value, setValue] = React.useState(choice); choice = value;
    return <ExternalModelControls options={{ capabilities: { ...capabilities(), configOptions: [{ id: 'tools', name: 'Tools', type: 'boolean', currentValue: true, options: [] }] }, choice: value, onChange: setValue, onInteract: () => {} }} />;
  }
  await act(async () => root.render(<Controls />));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Tools"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => toggle.click()); expect(choice.config).toEqual({ tools: 'false' });
  await click('Restore session settings');
  expect(choice.config).toBeUndefined(); expect(toggle.getAttribute('aria-checked')).toBe('true');
});

it('places Claude modes under permissions and keeps an ACP mode on its own control', async () => {
  fixture();
  const renderModes = (modeKind: 'work' | 'permission') => act(async () => root.render(<ExternalModeControls options={{
    capabilities: { ...capabilities(), modeKind }, choice: { mode: 'auto' }, onChange: () => {}, onInteract: () => {},
  }} />));
  await renderModes('permission');
  expect(container.querySelector('button[aria-label="Permissions"]')?.textContent).toBe('Auto');
  expect(container.querySelector('button[aria-label="Mode"]')).toBeNull();
  await renderModes('work');
  expect(container.querySelector('button[aria-label="Mode"]')?.classList.contains('composer-icon-tint')).toBe(true);
  expect(container.querySelector('button[aria-label="Permissions"]')).toBeNull();
});

it('keeps the latest rapid backend switch while an older preparation is being cancelled', async () => {
  const { api } = fixture(); let finish!: () => void;
  f.settings!.agents.push({ id: 'third', name: 'Third', harness: 'acp', enabled: true, command: 'third', args: [] });
  api.create.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(snapshot().conversation); }));
  await renderDraft(); await focusComposer();
  await act(async () => { button('Choose another Agent').click(); button('Choose third Agent').click(); });
  await act(async () => finish());
  expect(useThreadDraftStore.getState().drafts.draft.harnessId).toBe('third');
  expect(api.disconnect).toHaveBeenCalledOnce(); expect(api.discardDraft).toHaveBeenCalledOnce();
  expect(api.create.mock.calls.map(([input]) => input.configurationId)).toEqual(['agent', 'third']);
  expect(api.connect).toHaveBeenCalledOnce(); expect(sendThreadDraft).not.toHaveBeenCalled();
});

it('uses source Host configuration and model defaults, never the coordinating Host same-ID profile', async () => {
  const { api } = fixture();
  const owner = { kind: 'managed_host' as const, hostId: 'source-host', connectionId: 'source-connection', endpointIdentity: 'source-endpoint' };
  api.settings.mockResolvedValue({ revision: 3, defaultAgent: 'agent', agents: [{ ...f.settings!.agents[0]!, name: 'Source Agent', defaults: { model: 'source-model' } }] });
  useThreadDraftStore.getState().patch('draft', { sourceSelection: { resourceOwner: owner, path: '/project', mode: 'live_root', contentMode: 'saved-files', captureScopes: [] }, externalModels: { agent: 'coordinator-model' } });
  await renderDraft();
  expect(api.settings).toHaveBeenCalledWith(expect.any(AbortSignal), owner, false);
  expect(f.composer?.executor.kind === 'harness' && f.composer.executor.options.choice.model).toBe('source-model');
  expect(api.create).not.toHaveBeenCalled();
  await focusComposer();
  expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ source: { resourceOwner: owner, path: '/project' }, title: 'Source Agent' }));
});

it('does not fall back to coordinating Host agents or cached capabilities when source settings fail', async () => {
  const { api } = fixture();
  api.settings.mockRejectedValue(new Error('Source Host unavailable'));
  f.settings!.capabilityCache = { agent: { capabilities: capabilities(), cachedAt: 1 } };
  useThreadDraftStore.getState().patch('draft', { sourceSelection: { resourceOwner: { kind: 'managed_host', hostId: 'offline', connectionId: 'offline-connection', endpointIdentity: 'offline-endpoint' }, path: '/project', mode: 'live_root', contentMode: 'saved-files', captureScopes: [] } });
  await renderDraft();
  expect(button('Send').disabled).toBe(true);
  expect(f.composer?.executor.kind === 'harness' && f.composer.executor.options.capabilities).toBeUndefined();
  await focusComposer();
  expect(api.create).not.toHaveBeenCalled();
  expect(useThreadDraftStore.getState().drafts.draft?.text).toBe('Original question');
});


it('retains the original draft source and preparation key until source-switch cleanup is confirmed', async () => {
  const { api } = fixture();
  await renderDraft(); await focusComposer();
  const key = useThreadDraftStore.getState().drafts.draft?.externalPreparationKey;
  api.discardDraft.mockRejectedValueOnce(new Error('Cleanup outcome unknown'));
  await click('Workspace'); await click('Choose source Host');
  expect(useThreadDraftStore.getState().drafts.draft).toMatchObject({ externalPreparationKey: key, externalConversationId: 'prepared', workspacePath: '/project' });
  expect(useThreadDraftStore.getState().drafts.draft?.sourceSelection).toBeUndefined();
  expect(api.settings).not.toHaveBeenCalled();
  await click('Choose source Host');
  expect(useThreadDraftStore.getState().drafts.draft?.sourceSelection?.resourceOwner).toMatchObject({ kind: 'managed_host', hostId: 'source-host' });
  expect(useThreadDraftStore.getState().drafts.draft?.externalPreparationKey).toBeUndefined();
  expect(api.create).toHaveBeenCalledOnce();
});


function activeConversation(steering = true) {
  const result = fixture(), view = result.views.get('prepared')!;
  view.connected = true; view.capabilities = { ...capabilities(), steering };
  view.conversation.activeTurn = 'active';
  view.turns.push({ id: 'active', conversationId: 'prepared', key: 'active-key', status: 'running', createdAt: 1, updatedAt: 1 });
  const draftKey = `external-draft:${f.host}:prepared`;
  useThreadDraftStore.getState().patch(draftKey, { text: 'Supplement', externalModels: { agent: 'first' },
    externalOptions: { agent: { thinking: 'high', mode: 'auto', config: { verbosity: 'long' } } } });
  return { ...result, view, draftKey };
}
