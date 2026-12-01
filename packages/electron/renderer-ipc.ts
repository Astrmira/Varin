import { BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';
import log from 'electron-log/main.js';
import { isVarinDesktopCommand, type DesktopDialogFileGrant, type VarinDesktopCommand, type VarinDesktopCommandResult } from '@varin/application-client/desktop';
import { nativeText } from './native-i18n.js';
import { createPreloadBootstrapPayload, isTrustedLocalRendererUrl, REMOTE_SAFE_DESKTOP_COMMANDS, type PreloadBootstrapInput, type RendererTrustOptions } from './renderer-security-policy.js';
import { errorMessage, recordOf } from './runtime-types.js';

interface DesktopRendererIpc {
  trust(): RendererTrustOptions;
  bootstrap(window: BrowserWindow | null): PreloadBootstrapInput;
  invoke(window: BrowserWindow | null, command: VarinDesktopCommand, args: Record<string, unknown>): Promise<VarinDesktopCommandResult<VarinDesktopCommand>>;
  nativeFileGrants: boolean;
  grantFile(filePath: string): Promise<DesktopDialogFileGrant>;
}

const senderUrl = (event: IpcMainEvent | IpcMainInvokeEvent): string => {
  const frameUrl = event.senderFrame?.url;
  return frameUrl || event.sender.getURL();
};

export function registerDesktopRendererIpc(options: DesktopRendererIpc): void {
  const isLocal = (event: IpcMainInvokeEvent) => isTrustedLocalRendererUrl(senderUrl(event), options.trust());
  const windowFor = (event: IpcMainEvent | IpcMainInvokeEvent) => BrowserWindow.fromWebContents(event.sender);
  const denied = (channel: string): never => {
    log.warn(`[ipc] rejected ${channel} from non-local renderer`);
    throw new Error('IPC not available for this origin');
  };

  ipcMain.on('varin:bootstrap', (event) => {
    event.returnValue = createPreloadBootstrapPayload({
      ...options.bootstrap(windowFor(event)),
      ...options.trust(),
      senderUrl: senderUrl(event),
    });
  });

  ipcMain.handle('varin:invoke', async (event, rawCommand: unknown, rawArgs: unknown) => {
    const command = isVarinDesktopCommand(rawCommand) ? rawCommand : null;
    if (!isLocal(event) && (!command || !REMOTE_SAFE_DESKTOP_COMMANDS.has(command))) denied(command ?? 'unknown command');
    if (!command) throw new Error('Unknown desktop command');
    return options.invoke(windowFor(event), command, recordOf(rawArgs));
  });

  ipcMain.handle('varin:dialog:open', async (event, rawOptions: unknown) => {
    if (!isLocal(event)) denied('dialog:open');
    const input = recordOf(rawOptions);
    const window = windowFor(event);
    const title = typeof input.title === 'string' ? input.title : '';
    const defaultPath = typeof input.defaultPath === 'string' ? input.defaultPath.trim() : '';
    const filters = Array.isArray(input.filters) ? input.filters.map((value) => {
      const filter = recordOf(value);
      return {
        name: typeof filter.name === 'string' && filter.name.trim() ? filter.name : nativeText('Files'),
        extensions: Array.isArray(filter.extensions)
          ? filter.extensions.filter((extension): extension is string => typeof extension === 'string' && Boolean(extension.trim()))
          : [],
      };
    }) : [];
    const properties: NonNullable<OpenDialogOptions['properties']> = [
      input.directory ? 'openDirectory' : 'openFile',
      'createDirectory',
    ];
    if (input.multiple) properties.splice(1, 0, 'multiSelections');
    const dialogOptions: OpenDialogOptions = {
      title: title || nativeText(input.directory ? 'Select Folder' : 'Open File'),
      buttonLabel: nativeText(input.directory ? 'Select Folder' : 'Open'),
      ...(defaultPath ? { defaultPath } : {}),
      ...(filters.length ? { filters } : {}),
      properties,
    };
    const result = window ? await dialog.showOpenDialog(window, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled) return null;
    if (!input.returnGrant) return input.multiple ? result.filePaths : result.filePaths[0] || null;

    const grant = async (filePath: string) => {
      if (input.directory || !options.nativeFileGrants) return { path: filePath };
      try {
        return await options.grantFile(filePath);
      } catch (error) {
        log.warn(`[ipc] failed to mint outside file grant: ${errorMessage(error)}`);
        return { path: filePath };
      }
    };
    if (input.multiple) return Promise.all(result.filePaths.map(grant));
    return result.filePaths[0] ? grant(result.filePaths[0]) : null;
  });

  ipcMain.handle('varin:file:grant-existing', async (event, filePath: unknown) => {
    if (!isLocal(event)) denied('file:grant-existing');
    const target = typeof filePath === 'string' ? filePath.trim() : '';
    if (!target) throw new Error('Path is required');
    return options.grantFile(target);
  });
}
