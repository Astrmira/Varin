import { app, BrowserWindow, powerMonitor } from 'electron';

interface ConversationWindows {
  protocol: string;
  quitState: { quitRequested: boolean; trayEnabled: boolean; installingUpdate: boolean };
  isConversationWindow(window: BrowserWindow): boolean;
  handleDeepLinks(urls: string[]): void;
  openMainWindow(): Promise<unknown>;
  focusForegroundWindow(): void;
  resolveTraySurface(): BrowserWindow | null | undefined;
  requestQuit(): Promise<unknown>;
}

export function registerDesktopWindowLifecycle(windows: ConversationWindows): void {
  const conversations = () => BrowserWindow.getAllWindows().filter(windows.isConversationWindow);
  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    const { quitRequested, trayEnabled, installingUpdate } = windows.quitState;
    if (trayEnabled && !quitRequested) return;
    if (installingUpdate) app.quit();
    else void windows.requestQuit();
  });

  app.on('second-instance', (_event, argv) => {
    const urls = argv.filter(arg => arg.startsWith(`${windows.protocol}://`));
    if (urls.length) windows.handleDeepLinks(urls);
    if (conversations().length) windows.focusForegroundWindow();
    else void windows.openMainWindow();
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    windows.handleDeepLinks([url]);
    if (!conversations().length) void windows.openMainWindow();
  });

  app.on('activate', async () => {
    const open = conversations();
    if (!open.length) {
      await windows.openMainWindow();
      return;
    }
    // Restore a minimized conversation or mini-chat even if it is the only window.
    const remembered = windows.resolveTraySurface();
    const target = remembered && !remembered.isDestroyed()
      ? remembered
      : (open.find(window => window.isVisible() && !window.isMinimized()) ?? open[0]);
    if (!target) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  });
}

/** Register after app.whenReady() and remove the listener when Electron quits. */
export function observeDesktopResume(onResume: (timestamp: number) => void): void {
  const resume = () => onResume(Date.now());
  powerMonitor.on('resume', resume);
  app.once('will-quit', () => powerMonitor.removeListener('resume', resume));
}
