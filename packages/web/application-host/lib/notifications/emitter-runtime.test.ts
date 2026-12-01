import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

import { createHostUiEvents } from './emitter-runtime.js';

const createRuntime = (overrides = {}) => createHostUiEvents({
  process: { stdout: { write: vi.fn() } },
  getDesktopNotifyEnabled: () => true,
  desktopNotifyPrefix: '[desktop-notify]',
  ...overrides,
});

describe('notification emitter runtime', () => {
  it('encodes a host event once and drops a disconnected subscriber', () => {
    const { varinStream, notificationStream } = createRuntime();
    const first = { write: vi.fn() };
    const second = { write: vi.fn() };
    const disconnected = { write: vi.fn(() => { throw new Error('socket closed'); }) };
    const notification = { write: vi.fn() };
    for (const client of [first, disconnected, second]) varinStream.clients().add(client as unknown as Response);
    notificationStream.clients().add(notification as unknown as Response);
    const toJSON = vi.fn(() => ({ type: 'varin:settings-changed' }));
    varinStream.publish({ toJSON });
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(first.write).toHaveBeenCalledWith('data: {"type":"varin:settings-changed"}\n\n');
    expect(second.write).toHaveBeenCalledWith(first.write.mock.calls[0]![0]);
    expect(varinStream.clients().size).toBe(2);
    expect(notification.write).not.toHaveBeenCalled();
  });

  it('reports desktop delivery through the injected native callback', () => {
    const onDesktopNotification = vi.fn();
    const runtime = createRuntime({ onDesktopNotification });
    const payload = { title: 'Ready', body: 'Done' };

    expect(runtime.emitDesktopNotification(payload)).toBe(true);
    expect(onDesktopNotification).toHaveBeenCalledWith(payload);
  });

  it('reports stdout desktop delivery for legacy shells', () => {
    const write = vi.fn();
    const runtime = createRuntime({ process: { stdout: { write } } });

    expect(runtime.emitDesktopNotification({ title: 'Ready' })).toBe(true);
    expect(write).toHaveBeenCalledWith('[desktop-notify]{"title":"Ready"}\n');
  });

  it('marks UI broadcasts that were already delivered natively', () => {
    const write = vi.fn();
    const runtime = createRuntime();
    runtime.notificationStream.clients().add({ write } as unknown as Response);

    runtime.broadcastUiNotification({ title: 'Ready' }, { desktopNotificationDelivered: true });

    expect(write).toHaveBeenCalledWith(`data: ${JSON.stringify({
      type: 'varin:notification',
      properties: {
        title: 'Ready',
        desktopNotificationDelivered: true,
        desktopStdoutActive: true,
      },
    })}\n\n`);
  });
});
