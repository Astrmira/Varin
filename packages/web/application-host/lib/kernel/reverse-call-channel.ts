export type ReverseCallResponse<Channel extends string, Result> = {
  v: 1;
  kind: `${Channel}-response`;
  id: string;
  kernelEpoch: string;
  result: Result;
};

export const reverseCallRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const reverseCallText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

interface ReverseCall<Query, Result> {
  readonly query: Query | undefined;
  readonly epoch: string;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  reply(result: Result): Promise<void>;
}

interface Entry<Query> {
  query: Query | undefined;
  controller: AbortController;
  settled: Promise<void>;
}

/** Tracks owner work through settlement, including calls that reply before their owner stops. */
export class ReverseCallChannel<Channel extends string, Query, Result> {
  readonly #active = new Map<string, Map<string, Entry<Query>>>();
  #generation = 0;
  readonly frameKinds: readonly string[];

  constructor(
    private readonly name: Channel,
    private readonly currentEpoch: () => string | null,
    private readonly send: (frame: ReverseCallResponse<Channel, Result>) => Promise<void>,
    private readonly transportFailed: () => void,
    private readonly validateQuery: (value: unknown) => value is Query,
    notices: readonly string[] = [],
  ) {
    this.frameKinds = [`${name}-request`, `${name}-cancel`, ...notices.map(notice => `${name}-${notice}`)];
  }

  consume(
    value: unknown,
    execute: (call: ReverseCall<Query, Result>) => Promise<void>,
    cancelReason?: () => unknown,
  ): boolean {
    if (!reverseCallRecord(value)) return false;
    const kind = value.kind;
    if (kind !== `${this.name}-request` && kind !== `${this.name}-cancel`) return false;
    if (!this.#admitted(value) || !reverseCallText(value.id)) return true;
    const id = value.id;
    const epoch = value.kernelEpoch;
    if (kind === `${this.name}-cancel`) {
      this.#active.get(epoch)?.get(id)?.controller.abort(cancelReason?.());
      return true;
    }
    const calls = this.#active.get(epoch) ?? new Map<string, Entry<Query>>();
    if (calls.has(id)) return true;
    const query = this.validateQuery(value.query) ? value.query : undefined;
    const controller = new AbortController();
    const generation = this.#generation;
    let complete!: () => void;
    const settled = new Promise<void>(resolve => { complete = resolve; });
    const entry: Entry<Query> = { query, controller, settled };
    calls.set(id, entry);
    this.#active.set(epoch, calls);
    const isCurrent = () => generation === this.#generation && epoch === this.currentEpoch();
    let replied = false;
    void (async () => {
      try {
        await execute({
          query, epoch, signal: controller.signal, isCurrent,
          reply: async result => {
            if (replied || !isCurrent()) return;
            replied = true;
            try {
              await this.send({ v: 1, kind: `${this.name}-response`, id, kernelEpoch: epoch, result });
            } catch {
              if (isCurrent()) this.transportFailed();
            }
          },
        });
      } catch {
        if (isCurrent()) this.transportFailed();
      } finally {
        calls.delete(id);
        if (!calls.size) this.#active.delete(epoch);
        complete();
      }
    })();
    return true;
  }

  consumeNotice(value: unknown, suffix: string, receive: (frame: Record<string, unknown>) => void): boolean {
    if (!reverseCallRecord(value) || value.kind !== `${this.name}-${suffix}`) return false;
    if (this.#admitted(value)) receive(value);
    return true;
  }

  #admitted(frame: Record<string, unknown>): frame is Record<string, unknown> & { kernelEpoch: string } {
    return frame.v === 1 && reverseCallText(frame.kernelEpoch) && frame.kernelEpoch === this.currentEpoch();
  }

  #entries(): Entry<Query>[] {
    return [...this.#active.values()].flatMap(calls => [...calls.values()]);
  }

  cancelWhere(match: (query: Query) => boolean, reason?: unknown): void {
    for (const entry of this.#entries()) {
      if (entry.query !== undefined && match(entry.query)) entry.controller.abort(reason);
    }
  }

  close(reason?: unknown): Promise<void> {
    this.#generation += 1;
    const pending = this.#entries();
    for (const entry of pending) entry.controller.abort(reason);
    return Promise.all(pending.map(entry => entry.settled)).then(() => undefined);
  }

  async drain(match?: (query: Query) => boolean, cancelReason?: unknown): Promise<void> {
    for (;;) {
      const pending = this.#entries().filter(entry => !match || entry.query !== undefined && match(entry.query));
      if (!pending.length) return;
      if (cancelReason !== undefined) for (const entry of pending) entry.controller.abort(cancelReason);
      await Promise.all(pending.map(entry => entry.settled));
    }
  }
}
