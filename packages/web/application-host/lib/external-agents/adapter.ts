import type {
  ExternalAgentCapabilities,
  ExternalContextUsage,
  ExternalInput,
  ExternalInteraction,
  ExternalInteractionResponse,
  ExternalItem,
  ExternalNativeActivity,
  ExternalTurn,
  ExternalTurnExecution,
} from '@varin/application-client';

export interface HarnessInput extends Omit<ExternalInput, 'attachments'> {
  control?: 'compact';
  /** Catalog identity for controlled writes made during this execution. */
  recoveryAnchor?: import('../kernel/protocol.generated.js').RecoveryAnchor;
  /** Host-prepared immutable paths. Never accepted from public input. */
  files?: Array<{ attachment: import('@varin/protocol').Attachment; path: string }>;
}

/** A native acknowledgement, never a claim that the model has read the input. */
export interface HarnessSteeringReceipt {
  inputId: string;
  disposition: 'appended' | 'queued' | 'handled' | 'retry_next';
  nativeId?: string;
}
export interface HarnessSteeringOptions {
  inputId: string;
  expectedNativeId?: string;
  /** Must commit the dispatch intent before a native effect is possible. */
  beforeDispatch(nativeId?: string): Promise<void>;
}
/** Only this explicit negative receipt is safe to retry as a different delivery. */
export class HarnessSteeringRejected extends Error {
  constructor(message: string) { super(message); this.name = 'HarnessSteeringRejected'; }
}
export function assertSteeringContent(input: HarnessInput) {
  if (input.model !== undefined || input.thinking !== undefined || input.mode !== undefined ||
      Object.keys(input.config ?? {}).length)
    throw new HarnessSteeringRejected('Current-turn supplements cannot change model, thinking, mode or configuration; send those options with the next turn');
}

export interface HarnessSink {
  /** Durably record delivery intent after configuration succeeds and before sending input. */
  beforeDispatch?(): Promise<void>;
  started?(nativeId: string): void;
  execution?(value: ExternalTurnExecution): void;
  item(item: Omit<ExternalItem, 'turnId'>): void;
  interaction(
    request: Omit<ExternalInteraction, 'turnId'>,
    signal?: AbortSignal,
  ): Promise<ExternalInteractionResponse>;
  usage(usage: NonNullable<ExternalTurn['usage']>): void;
}

type HarnessResult = Awaited<ReturnType<HarnessConnection['prompt']>>;
type Interaction = Parameters<HarnessSink['interaction']>[0];
type SessionEvent = { inputId: string } & (
  | { kind: 'started'; nativeId: string }
  | { kind: 'execution'; value: ExternalTurnExecution }
  | { kind: 'item'; item: Parameters<HarnessSink['item']>[0] }
  | { kind: 'usage'; usage: Parameters<HarnessSink['usage']>[0] }
  | { kind: 'interaction'; request: Interaction; signal?: AbortSignal | undefined;
      respond(value: ExternalInteractionResponse): void; reject(reason: unknown): void }
  | { kind: 'settled'; result: HarnessResult }
  | { kind: 'failed'; reason: unknown }
);
type SessionSubscriber = (event: SessionEvent) => boolean;

/** Connection-lifetime delivery for adapters that still parse native prompt
 * callbacks. Catalog scheduling and result publication consume one event path. */
export function createHarnessSessionEvents(connection: HarnessConnection) {
  const subscribers = new Set<SessionSubscriber>();
  function emit(event: SessionEvent) {
    let handled = false;
    for (const subscriber of subscribers) handled = subscriber(event) || handled;
    return handled;
  }
  return {
    onEvent(subscriber: SessionSubscriber) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    submit(input: HarnessInput, { inputId, beforeDispatch }: { inputId: string; beforeDispatch?: HarnessSink['beforeDispatch'] }) {
      void connection.prompt(input, {
        ...(beforeDispatch ? { beforeDispatch } : {}),
        started: nativeId => emit({ inputId, kind: 'started', nativeId }),
        execution: value => emit({ inputId, kind: 'execution', value }),
        item: item => emit({ inputId, kind: 'item', item }),
        usage: usage => emit({ inputId, kind: 'usage', usage }),
        interaction: (request, signal) => new Promise((respond, reject) => {
          if (!emit({ inputId, kind: 'interaction', request, signal, respond, reject })) respond({ cancelled: true });
        }),
      }).then(result => emit({ inputId, kind: 'settled', result }), reason => emit({ inputId, kind: 'failed', reason }));
    },
  };
}

export async function observeHarnessInput(events: ReturnType<typeof createHarnessSessionEvents>, inputId: string,
  input: HarnessInput, observer: HarnessSink) {
  let dispose: (() => void) | undefined;
  try {
    return await new Promise<HarnessResult>((resolve, reject) => {
      dispose = events.onEvent(event => {
        if (event.inputId !== inputId) return false;
        switch (event.kind) {
          case 'started': observer.started?.(event.nativeId); break;
          case 'execution': observer.execution?.(event.value); break;
          case 'item': observer.item(event.item); break;
          case 'usage': observer.usage(event.usage); break;
          case 'interaction': void observer.interaction(event.request, event.signal).then(event.respond, event.reject); break;
          case 'settled': resolve(event.result); break;
          case 'failed': reject(event.reason); break;
        }
        return true;
      });
      events.submit(input, { inputId, beforeDispatch: observer.beforeDispatch });
    });
  } finally { dispose?.(); }
}

export function describeTurnExecution(
  capabilities: ExternalAgentCapabilities,
  { model, thinking }: NonNullable<ExternalAgentCapabilities['current']> = capabilities.current ?? {},
): ExternalTurnExecution {
  const modelName = model && capabilities.models.find(entry => entry.id === model)?.name;
  const thinkingName = thinking && capabilities.configOptions?.find(option => option.category === 'thought_level')
    ?.options.find(option => option.value === thinking)?.name;
  return {
    ...(model ? { model } : {}),
    ...(modelName && modelName !== model ? { modelName } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thinkingName && thinkingName !== thinking ? { thinkingName } : {}),
  };
}
export interface HarnessConnection {
  sessionId: string;
  capabilities: ExternalAgentCapabilities;
  editHistory?(cut: HarnessHistoryCut, committing: () => void): Promise<string | null | void>;
  suggestNextInput?(nativeTurnId: string, signal: AbortSignal): Promise<NativeNextStep>;
  /** Native protocol occupancy, never billing counters or guessed model limits. */
  readonly contextUsage?: ExternalContextUsage | undefined;
  onContextUsage?(listener: (usage: ExternalContextUsage | undefined) => void): () => void;
  /** Native work may outlive the admitted turn. Unknown tasks are never inferred. */
  readonly backgroundTasks?: number;
  readonly nativeActivity?: readonly ExternalNativeActivity[];
  onActivity?(listener: () => void): () => void;
  readonly failure?: Error | undefined;
  onFailure?(listener: (error: Error) => void): () => void;
  onCapabilities?(listener: () => void): () => void;
  /** Refresh metadata only; must not restart the session or dispatch input. */
  refreshCapabilities?(): Promise<void>;
  prompt(
    input: HarnessInput,
    sink: HarnessSink,
  ): Promise<{
    status: 'completed' | 'failed' | 'cancelled';
    error?: string | undefined;
    nativeId?: string | undefined;
  }>;
  /** Optional until the native protocol can safely append to the owned execution. */
  steer?(input: HarnessInput, options: HarnessSteeringOptions): Promise<HarnessSteeringReceipt>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessHistoryCut {
  beforeTurnId: string;
  latestTurnId: string;
  keptTurnId: string | null;
}

export type NativeNextStep = { kind: 'native'; text?: string } | { kind: 'unsupported' };
