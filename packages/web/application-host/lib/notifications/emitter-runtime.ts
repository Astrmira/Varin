import type { Response } from 'express';

type NotificationPayload = Record<string, unknown>;
type DesktopDelivery = (payload: NotificationPayload) => boolean | void;

const eventFrame = (payload: NotificationPayload): string => `data: ${JSON.stringify(payload)}\n\n`;

function createEventStream() {
  const clients = new Set<Response>();
  return {
    clients: () => clients,
    publish(payload: NotificationPayload): void {
      if (!clients.size) return;
      let frame: string;
      try { frame = eventFrame(payload); } catch { return; }
      for (const response of clients) {
        if (response.writableEnded || response.destroyed) {
          clients.delete(response);
          continue;
        }
        try { response.write(frame); } catch { clients.delete(response); }
      }
    },
  };
}

interface HostUiEventDependencies {
  desktopNotifyPrefix: string;
  getDesktopNotifyEnabled(): boolean;
  onDesktopNotification?: DesktopDelivery | undefined;
  process: { stdout: { write(value: string): unknown } };
}

export const createHostUiEvents = (dependencies: HostUiEventDependencies) => {
  const {
    process,
    getDesktopNotifyEnabled,
    desktopNotifyPrefix,
    // Optional: in-process desktop shells (Electron main) inject a callback so
    // notifications are delivered as a direct function call instead of a stdout
    // stringly-typed IPC.
    onDesktopNotification,
  } = dependencies;

  const notificationStream = createEventStream();
  const varinStream = createEventStream();
  const writeSseEvent = (res: Response, payload: NotificationPayload): void => {
    res.write(eventFrame(payload));
  };

  const emitDesktopNotification = (payload: unknown): boolean => {
    const desktopNotifyEnabled = getDesktopNotifyEnabled();
    if (!desktopNotifyEnabled) {
      return false;
    }

    if (!payload || typeof payload !== 'object') {
      return false;
    }

    if (onDesktopNotification) {
      try {
        return onDesktopNotification(payload as NotificationPayload) !== false;
      } catch {
        // ignore host-side throw
      }
      return false;
    }

    try {
      // stdout fallback for runtimes that parse the one-line `${prefix}{json}` protocol.
      process.stdout.write(`${desktopNotifyPrefix}${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      // ignore
    }

    return false;
  };

  const broadcastUiNotification = (
    payload: unknown,
    options: { desktopNotificationDelivered?: boolean | undefined } = {},
  ): void => {
    const desktopNotifyEnabled = getDesktopNotifyEnabled();
    if (!payload || typeof payload !== 'object') {
      return;
    }

    const desktopNotificationDelivered = options.desktopNotificationDelivered === true;

    const syntheticPayload = {
      type: 'varin:notification',
      properties: {
        ...(payload as NotificationPayload),
        // Tell local desktop UI whether a native channel already accepted this
        // notification. If so, the SSE/WS event is informational only and must
        // not create a second OS notification.
        desktopNotificationDelivered,
        // Legacy marker retained for older clients that only know about stdout.
        desktopStdoutActive: desktopNotifyEnabled,
      },
    };

    notificationStream.publish(syntheticPayload);
  };

  return {
    notificationStream,
    varinStream,
    writeSseEvent,
    emitDesktopNotification,
    broadcastUiNotification,
  };
};
