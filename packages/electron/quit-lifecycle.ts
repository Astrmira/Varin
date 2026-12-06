interface QuitEvent { preventDefault(): void }
interface QuitApplication {
  on(event: 'before-quit' | 'will-quit', listener: (event: QuitEvent) => void): unknown;
  quit(): void;
  exit(code: number): void;
}
interface QuitState {
  quitRequested: boolean;
  quitConfirmed: boolean;
  quitInProgress: boolean;
  quitConfirmationPending: boolean;
  installingUpdate: boolean;
}

/** Electron closes its windows between before-quit and will-quit. Keep the
 * embedded Host alive throughout that interval so renderers can flush and
 * disconnect normally; drain native services only after the windows are gone. */
export function createQuitLifecycle({ app, state, requestConfirmation, prepare, reportError }: {
  app: QuitApplication;
  state: QuitState;
  requestConfirmation(): void;
  prepare(): Promise<void>;
  reportError(error: unknown): void;
}) {
  let draining: Promise<void> | null = null;
  let update: { install: (() => void) | null; resolve(): void; reject(error: Error): void } | null = null;

  const failUpdate = (error: Error) => {
    if (!update) return;
    const pending = update;
    update = null;
    state.installingUpdate = false;
    state.quitRequested = false;
    pending.reject(error);
  };

  app.on('before-quit', event => {
    if (state.installingUpdate) { state.quitRequested = true; return; }
    if (!state.quitConfirmed) {
      event.preventDefault();
      state.quitRequested = false;
      requestConfirmation();
      return;
    }
    state.quitRequested = true;
  });

  app.on('will-quit', event => {
    event.preventDefault();
    if (update?.install) {
      const install = update.install;
      update.install = null;
      // Closing windows can be vetoed by an unsaved form. Hand off only
      // once Electron has accepted every close, with the Host still live.
      setImmediate(() => {
        try { install(); } catch (error) {
          failUpdate(error instanceof Error ? error : new Error(String(error)));
        }
      });
      return;
    }
    update?.resolve();
    update = null;
    draining ??= Promise.resolve().then(prepare).catch(reportError).finally(() => app.exit(0));
  });

  return {
    confirm() {
      if (state.quitInProgress) return;
      state.quitInProgress = true;
      state.quitRequested = true;
      state.quitConfirmed = true;
      // Re-enter Electron's normal close/beforeunload sequence, rather than
      // stopping the Host while the user still has an active conversation.
      app.quit();
    },
    cancel() {
      if (update) {
        failUpdate(new Error('Save or discard unsaved changes in Varin before restarting to update.'));
        return;
      }
      if (!state.quitInProgress || draining) return;
      state.quitInProgress = false;
      state.quitRequested = false;
      state.quitConfirmed = false;
      state.quitConfirmationPending = false;
    },
    installUpdate(install: () => void) {
      return new Promise<void>((resolve, reject) => {
        update = { install, resolve, reject };
        state.installingUpdate = true;
        state.quitRequested = true;
        state.quitConfirmationPending = false;
        try { app.quit(); } catch (error) {
          failUpdate(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    failUpdate,
  };
}
