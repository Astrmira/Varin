import { formatMessageTime, resolveMessageTimeSettings, type HarnessSettingsInput, type MessageTimeObservation, type MessageTimeSettings } from '@varin/protocol';
import type { AgentSettingsService } from '../models/settings.js';
import type { KernelClient } from './kernel-client.js';
import type { MessageTimeConfigParams } from './protocol.generated.js';

function selectMessageTime(document: Record<string, unknown>): MessageTimeSettings {
  return resolveMessageTimeSettings((document.harness as HarnessSettingsInput | undefined)?.context?.messageTime);
}

/** The same Host setting supplies both user admission and the native delivery clock. */
export function createRuntimeMessageTime(settings: AgentSettingsService['global'], onError: (error: unknown) => void) {
  const read = async () => selectMessageTime((await settings.read()).document);
  const projection = (value: MessageTimeSettings): MessageTimeConfigParams => ({
    enabled: value.enabled,
    timeZone: new Intl.DateTimeFormat('en', value.timeZone ? { timeZone: value.timeZone } : {}).resolvedOptions().timeZone,
  });

  let initial: MessageTimeConfigParams | undefined;
  async function readInitial() {
    try {
      initial = projection(selectMessageTime((await settings.current()).document));
    } catch (error) {
      onError(error);
      initial = projection({ enabled: false, timeZone: null });
    }
    return initial;
  }

  function bind(kernel: Pick<KernelClient, 'handshake' | 'subscribeReady' | 'agentRuntimeRequest'>) {
    let active = true;
    let applied = initial;
    let pending = Promise.resolve();
    const synchronize = () => {
      const epoch = kernel.handshake?.kernelEpoch;
      if (!epoch) return;
      const current = () => active && kernel.handshake?.kernelEpoch === epoch;
      pending = pending.then(async () => {
        if (!current()) return;
        const desired = projection(await read());
        if (!current() || (desired.enabled === applied?.enabled && desired.timeZone === applied?.timeZone)) return;
        await kernel.agentRuntimeRequest('runtime.context.message_time.configure', desired);
        if (current()) applied = desired;
      }).catch(error => { if (current()) onError(error); });
    };
    const unsubscribeSettings = settings.subscribeSelection(selectMessageTime, synchronize);
    const unsubscribeReady = kernel.subscribeReady(() => {
      // The handshake installed its own snapshot. Catch edits made while the process opened.
      applied = initial;
      synchronize();
    });
    synchronize();
    return () => {
      active = false;
      unsubscribeReady();
      unsubscribeSettings();
    };
  }

  return { read, readInitial, bind };
}

export function parseClientTime(value: unknown): MessageTimeObservation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !('sentAt' in value) || typeof value.sentAt !== 'string'
    || !('timeZone' in value) || typeof value.timeZone !== 'string') throw new Error('Invalid message time observation');
  return { sentAt: value.sentAt, timeZone: value.timeZone };
}

export function messageSentTime(settings: MessageTimeSettings, observation?: MessageTimeObservation): string | undefined {
  if (!settings.enabled) return undefined;
  // API callers without a sending-device observation use UTC, independently of execution placement.
  return formatMessageTime(observation?.sentAt ?? Date.now(), settings.timeZone ?? observation?.timeZone ?? 'UTC');
}
