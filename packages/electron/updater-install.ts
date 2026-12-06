import type { AutoUpdater } from 'electron';

// electron-updater has the ZIP on disk before Squirrel has unpacked and
// verified it. Start that work on explicit restart, while the Host is live.
export function prepareMacUpdate(updater: AutoUpdater): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      updater.off('update-downloaded', downloaded);
      updater.off('update-not-available', unavailable);
      updater.off('error', failed);
    };
    const downloaded = () => { cleanup(); resolve(); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const unavailable = () => failed(new Error('macOS did not accept the downloaded update. Try again or install from the release page.'));
    updater.once('update-downloaded', downloaded);
    updater.once('update-not-available', unavailable);
    updater.once('error', failed);
    try { updater.checkForUpdates(); } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
