import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { DesktopHostsConfig } from '@varin/application-client';

const fixture = vi.hoisted(() => ({
  policy: vi.fn(() => null), get: vi.fn(), set: vi.fn(), navigate: vi.fn(), t: (key: string) => key,
  runtimeAPIs: vi.fn(), copy: vi.fn(),
}));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,qr' } }));
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: fixture.copy }));
vi.mock('@varin/application-client', async importOriginal => ({ ...await importOriginal<typeof import('@varin/application-client')>(),
  createHostConnectionsHttpAPI: () => ({ assertOwner: () => {}, hosts: { get: fixture.get, set: fixture.set, probe: async () => ({ status: 'ok', latencyMs: 1 }) }, ssh: {
    get: async () => ({ instances: [] }), set: async () => {}, imports: async () => [], status: async () => [], connect: async () => {}, disconnect: async () => {}, logs: async () => [], clearLogs: async () => {},
  } }),
}));
vi.mock('@/lib/desktop', () => ({ hasDesktopInvoke: () => true, isDesktopShell: () => true, isDesktopLocalOriginActive: () => false }));
vi.mock('@/lib/desktopHosts', () => ({ desktopHostsGet: () => { throw new Error('Client IPC must not be used'); }, desktopHostsSet: () => { throw new Error('Client IPC must not be used'); }, desktopHostProbe: () => { throw new Error('Client IPC must not be used'); },
  getDesktopHostApiUrl: (host: { url: string }) => host.url, normalizeHostUrl: (value: string) => value,
  redactSensitiveUrl: (value: string) => value, resolveDesktopHostUrl: (value: string) => ({ persistedUrl: value, redeemUrl: null }),
}));
vi.mock('@/lib/desktopSsh', () => {
  const noClientIPC = () => { throw new Error('Client IPC must not be used'); };
  return { createDesktopSshInstance: (id: string, sshCommand: string) => ({ id, sshCommand }), parseDesktopSshStatus: (status: unknown) => status,
    desktopSshInstancesGet: noClientIPC, desktopSshInstancesSet: noClientIPC, desktopSshImportHosts: noClientIPC, desktopSshStatus: noClientIPC,
    desktopSshConnect: noClientIPC, desktopSshDisconnect: noClientIPC, listenDesktopSshStatus: noClientIPC, desktopSshLogs: noClientIPC, desktopSshLogsClear: noClientIPC,
  };
});
vi.mock('@/lib/varinEvents', () => ({ subscribeVarinEvents: () => () => {} }));
vi.mock('@/hooks/useDeploymentPolicy', () => ({ useDeploymentPolicy: fixture.policy }));
vi.mock('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: fixture.runtimeAPIs }));
vi.mock('@/stores/useUIStore', () => ({ useUIStore: (selector: (state: object) => unknown) => selector({ timeFormatPreference: '24h', settingsRemoteInstancesSelectedId: null, setSettingsRemoteInstancesSelectedId: () => {} }) }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: fixture.t }) }));
vi.mock('@/lib/settings/drafts', () => ({ requestSettingsNavigation: (proceed: () => void) => fixture.navigate(proceed) }));
vi.mock('@/components/ui', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/sections/shared/SettingsActionBar', () => ({ SettingsActionBar: ({ dirty, saving, saveDisabled, onSave, onCancel, error }: { dirty: boolean; saving: boolean; saveDisabled: boolean; onSave(): unknown; onCancel(): void; error?: string }) => <footer>{error}<button disabled={!dirty || saving || saveDisabled} onClick={() => void onSave()}>Save draft</button><button onClick={onCancel}>Cancel draft</button></footer> }));
vi.mock('@/components/sections/shared/SettingsPageLayout', () => ({ SettingsPageLayout: ({ children }: React.PropsWithChildren) => <main>{children}</main> }));
vi.mock('@/components/sections/shared/SettingsSection', () => ({ SettingsSection: ({ children, headerAction }: React.PropsWithChildren<{ headerAction?: React.ReactNode }>) => <section>{headerAction}{children}</section>, SettingsGroupTitle: ({ children }: React.PropsWithChildren) => <h3>{children}</h3> }));
vi.mock('@/components/sections/shared/SettingsInfoHint', () => ({ SettingsInfoHint: () => null }));
vi.mock('@/components/ui/button', () => ({ Button: ({ size: _size, variant: _variant, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => <button {...props} /> }));
vi.mock('@/components/ui/input', () => ({ Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} /> }));
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ open, children }: React.PropsWithChildren<{ open?: boolean }>) => open === undefined ? children : open ? <aside>{children}</aside> : null,
  DialogTrigger: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  DialogContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>, DialogHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>, DialogTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2>, DialogDescription: ({ children }: React.PropsWithChildren) => <p>{children}</p>,
  DialogFooter: ({ children }: React.PropsWithChildren) => <footer>{children}</footer>,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: React.PropsWithChildren) => <>{children}</>,
  DropdownMenuContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: React.PropsWithChildren<{ onSelect(): void }>) => <button onClick={onSelect}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));
import { RemoteInstancesPage } from './RemoteInstancesPage';
import { SshConnectionLogs } from './SshConnectionLogs';
import { useSshConnectionActions } from './useSshConnectionActions';
import type { DesktopSshInstance, DesktopSshInstanceStatus } from '@/lib/desktopSsh';

let root: Root, container: HTMLDivElement;
const existing: DesktopHostsConfig = { hosts: [{ id: 'kept', label: 'Existing resource', url: 'https://existing.example', apiUrl: 'https://existing.example' }], defaultHostId: 'kept', initialHostChoiceCompleted: false };
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === text)!;
const change = (placeholder: string, value: string) => {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  const key = Object.keys(input).find(key => key.startsWith('__reactProps'))!;
  (input as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[key].onChange({ target: { value } });
};
beforeEach(() => {
  vi.clearAllMocks(); fixture.get.mockResolvedValue(structuredClone(existing)); fixture.set.mockResolvedValue(undefined);
  fixture.runtimeAPIs.mockReturnValue({});
  const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
  Object.defineProperty(window, 'location', { value: new URL('http://127.0.0.1:5181'), configurable: true });
  vi.stubGlobal('window', window); vi.stubGlobal('document', document); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('lets another connection work while the first connects and drops an old Host port retry', async () => {
  const owner = new AbortController();
  let failFirst!: (error: Error) => void;
  const connect = vi.fn((id: string) => id === 'first'
    ? new Promise<void>((_, reject) => { failFirst = reject; })
    : Promise.resolve());
  const upsertInstance = vi.fn(async () => {});
  const confirm = vi.fn(() => true);
  vi.stubGlobal('confirm', confirm);
  const transport = { connect, disconnect: vi.fn(async () => {}), retry: vi.fn(async () => {}), upsertInstance };
  function Controls({ id }: { id: string }) {
    const actions = useSshConnectionActions({ id } as DesktopSshInstance, null, owner.signal, transport);
    return <button onClick={actions.primary} disabled={actions.primaryBlocked}>Connect</button>;
  }

  await act(async () => root.render(<Controls id="first" />));
  await act(async () => button('Connect').click());
  expect(button('Connect').disabled).toBe(true);
  await act(async () => root.render(<Controls id="second" />));
  expect(button('Connect').disabled).toBe(false);
  await act(async () => button('Connect').click());
  expect(connect.mock.calls).toEqual([['first'], ['second']]);
  await act(async () => {
    owner.abort();
    failFirst(new Error('Address already in use'));
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(upsertInstance).not.toHaveBeenCalled();
});

it('lets a visible cancellation supersede the pending connect and its port retry', async () => {
  let failConnect!: (error: Error) => void;
  const connect = vi.fn(() => new Promise<void>((_, reject) => { failConnect = reject; }));
  const disconnect = vi.fn(async () => {});
  const upsertInstance = vi.fn(async () => {});
  const confirm = vi.fn(() => true);
  vi.stubGlobal('confirm', confirm);
  const signal = new AbortController().signal;
  const transport = { connect, disconnect, retry: vi.fn(async () => {}), upsertInstance };
  function Controls({ connecting }: { connecting: boolean }) {
    const status = connecting ? { phase: 'forwarding' } as DesktopSshInstanceStatus : null;
    const actions = useSshConnectionActions({ id: 'one' } as DesktopSshInstance, status, signal, transport);
    return <button onClick={actions.primary} disabled={actions.primaryBlocked}>Action</button>;
  }

  await act(async () => root.render(<Controls connecting={false} />));
  await act(async () => button('Action').click());
  await act(async () => root.render(<Controls connecting />));
  expect(button('Action').disabled).toBe(false);
  await act(async () => button('Action').click());
  expect(disconnect).toHaveBeenCalledWith('one');
  await act(async () => failConnect(new Error('Address already in use')));
  expect(confirm).not.toHaveBeenCalled();
  expect(upsertInstance).not.toHaveBeenCalled();
});

it('reads SSH logs once on open and discards a pending result when the connection owner changes', async () => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  let finishOldRead!: (lines: string[]) => void;
  const readOld = vi.fn(() => new Promise<string[]>(resolve => { finishOldRead = resolve; }));
  const readNew = vi.fn(async () => ['new owner output']);
  const clear = vi.fn(async () => {});
  const open = () => button('settings.remoteInstances.page.actions.logs').click();

  await act(async () => root.render(<SshConnectionLogs key="old" connectionId="same-id" label="Old Host" readLogs={readOld} clearLogs={clear} />));
  await act(async () => open());
  expect(readOld).toHaveBeenCalledExactlyOnceWith('same-id');

  await act(async () => root.render(<SshConnectionLogs key="new" connectionId="same-id" label="New Host" readLogs={readNew} clearLogs={clear} />));
  expect(container.querySelector('aside')).toBeNull();
  await act(async () => open());
  await act(async () => finishOldRead(['old owner output']));
  expect(readNew).toHaveBeenCalledExactlyOnceWith('same-id');
  expect(container.querySelector('pre')?.textContent).toBe('new owner output');
});

it('cannot replace an unread Host connection collection, then preserves the loaded baseline on add', async () => {
  let finish!: (value: DesktopHostsConfig) => void;
  fixture.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<RemoteInstancesPage view="resources" />));
  expect(button('settings.remoteInstances.direct.actions.add').disabled).toBe(true);
  expect(fixture.set).not.toHaveBeenCalled();
  await act(async () => finish(structuredClone(existing)));
  expect(button('settings.remoteInstances.direct.actions.add').disabled).toBe(false);
  await act(async () => button('settings.remoteInstances.direct.actions.add').click());
  await act(async () => { change('settings.remoteInstances.direct.field.labelPlaceholder', 'New resource'); change('settings.remoteInstances.direct.field.urlPlaceholder', 'https://new.example'); });
  await act(async () => button('Save draft').click());
  expect(fixture.set).toHaveBeenCalledOnce();
  expect(fixture.set.mock.calls[0][0]).toMatchObject({ defaultHostId: 'kept', initialHostChoiceCompleted: false, hosts: [{ label: 'New resource' }, existing.hosts[0]] });
});

it('keeps read failure distinct from an empty collection and preserves form text when a write fails', async () => {
  fixture.get.mockRejectedValueOnce(new Error('Host denied configuration read'));
  await act(async () => root.render(<RemoteInstancesPage view="resources" />));
  expect(button('settings.remoteInstances.direct.actions.add').disabled).toBe(true);
  expect(container.textContent).toContain('Host denied configuration read');
  expect(container.textContent).not.toContain('settings.remoteInstances.direct.state.empty');
  await act(async () => button('settings.common.actions.refresh').click());
  await act(async () => button('settings.remoteInstances.direct.actions.add').click());
  await act(async () => { change('settings.remoteInstances.direct.field.labelPlaceholder', 'Unsaved resource'); change('settings.remoteInstances.direct.field.urlPlaceholder', 'https://new.example'); });
  fixture.set.mockRejectedValueOnce(new Error('Host refused write'));
  await act(async () => button('Save draft').click());
  expect(container.querySelector<HTMLInputElement>('input[placeholder="settings.remoteInstances.direct.field.labelPlaceholder"]')?.value).toBe('Unsaved resource');
  expect(container.textContent).toContain('Host refused write');
  expect(container.textContent).toContain('Save draft');
});

it.each(['http://192.168.5.2:57123', null])('copies the Host-reported LAN address separately from the pairing link (%s)', async (lan) => {
  fixture.copy.mockResolvedValue({ ok: true });
  const createPairingSession = vi.fn(async () => ({
    pairing: { id: 'test', secret: 'test-secret', expiresAt: new Date(Date.now() + 60000).toISOString() },
    server: { label: 'Test Host', candidates: [{ type: 'lan', priority: 10, url: lan ?? 'http://127.0.0.1:57123' }] },
  }));
  fixture.runtimeAPIs.mockReturnValue({
    clientAuth: {
      listClients: async () => [],
      listPendingPairings: async () => [],
      getPairingTransports: async () => ({ local: 'http://127.0.0.1:57123', lan, lanListening: Boolean(lan), relayAvailable: false }),
      createPairingSession,
    },
  });

  await act(async () => root.render(<RemoteInstancesPage view="access" />));
  await act(async () => button('settings.remoteInstances.clientAuth.actions.addDevice').click());
  expect(container.querySelector('aside')?.textContent).toContain(`settings.remoteInstances.clientAuth.addDevice.summary.${lan ? 'lan' : 'local'}`);
  expect(createPairingSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    scope: lan ? 'auto' : 'local',
    includeLanCandidates: Boolean(lan),
  }));

  const copyAddress = button('settings.remoteInstances.clientAuth.actions.copyAddress');
  if (lan) {
    expect(container.querySelector('aside')?.textContent).toContain(lan);
    await act(async () => copyAddress.click());
    expect(fixture.copy).toHaveBeenLastCalledWith(lan);
  } else {
    expect(copyAddress).toBeUndefined();
  }
  await act(async () => button('settings.remoteInstances.clientAuth.actions.copyLink').click());
  expect(fixture.copy).toHaveBeenLastCalledWith(expect.stringMatching(/^varin:\/\/connect\?/));
});

it('revokes the selected Host’s desktop client without clearing this desktop’s credentials', async () => {
  const revokeClient = vi.fn(async () => ({ revoked: true }));
  fixture.runtimeAPIs.mockReturnValue({
    clientAuth: {
      listClients: async () => [{ id: 'remote-desktop', label: 'Their desktop', clientKind: 'desktop-local' }],
      listPendingPairings: async () => [],
      revokeClient,
    },
  });
  await act(async () => root.render(<RemoteInstancesPage view="access" />));
  expect(container.textContent).not.toContain('settings.remoteInstances.clientAuth.state.thisDevice');
  await act(async () => button('settings.remoteInstances.clientAuth.actions.revoke').click());
  expect(revokeClient).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('aside footer button:last-child')!.click());
  expect(revokeClient).toHaveBeenCalledWith('remote-desktop');
  expect(container.textContent).not.toContain('Client IPC must not be used');
});
