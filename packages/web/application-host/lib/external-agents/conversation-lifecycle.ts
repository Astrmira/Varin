type TransitionKind = 'authenticate' | 'disconnect' | 'retire' | 'reclaim' | 'reconnect';

interface Transition {
  kind: TransitionKind;
  done: Promise<unknown>;
}

interface ConversationActivity {
  transition?: Transition | undefined;
  turnDrain?: { requested: boolean; done: Promise<void> } | undefined;
  uses: Set<Promise<unknown>>;
}

/** Orders Host-side connection changes while the Catalog owns input and turn ordering. */
export class ExternalConversationLifecycle {
  private readonly conversations = new Map<string, ConversationActivity>();

  private activity(id: string): ConversationActivity {
    let activity = this.conversations.get(id);
    if (!activity) {
      activity = { uses: new Set() };
      this.conversations.set(id, activity);
    }
    return activity;
  }

  private release(id: string, activity: ConversationActivity): void {
    if (!activity.transition && !activity.turnDrain && !activity.uses.size) this.conversations.delete(id);
  }

  current(id: string): Transition | undefined { return this.conversations.get(id)?.transition; }
  inUse(id: string): boolean { return Boolean(this.conversations.get(id)?.uses.size); }
  activeTurns(id: string): Promise<void> | undefined { return this.conversations.get(id)?.turnDrain?.done; }

  transition<T>(id: string, kind: TransitionKind, run: () => Promise<T>): Promise<T> {
    const activity = this.activity(id);
    if (activity.transition) throw new Error('External conversation already owns a transition');
    const done = Promise.resolve().then(run).finally(() => {
      activity.transition = undefined;
      this.release(id, activity);
    });
    activity.transition = { kind, done };
    return done;
  }

  use<T>(id: string, run: () => Promise<T>): Promise<T> {
    const activity = this.activity(id);
    const done = Promise.resolve().then(run).finally(() => {
      activity.uses.delete(done);
      this.release(id, activity);
    });
    activity.uses.add(done);
    return done;
  }

  wakeTurns(id: string, drain: () => Promise<void>, onError: () => void): void {
    const activity = this.activity(id);
    if (activity.turnDrain) {
      activity.turnDrain.requested = true;
      return;
    }
    const turnDrain = {
      requested: true,
      done: Promise.resolve().then(async () => {
        try {
          while (turnDrain.requested) {
            turnDrain.requested = false;
            try { await drain(); }
            catch { onError(); }
          }
        } finally {
          activity.turnDrain = undefined;
          this.release(id, activity);
        }
      }),
    };
    activity.turnDrain = turnDrain;
  }

  counts() {
    let opening = 0, stopping = 0, running = 0;
    for (const { transition, turnDrain, uses } of this.conversations.values()) {
      if (transition?.kind === 'authenticate') opening += 1;
      else if (transition) stopping += 1;
      opening += uses.size;
      if (turnDrain) running += 1;
    }
    return { opening, stopping, running };
  }

  async drain(): Promise<void> {
    const pending: Promise<unknown>[] = [];
    for (const { transition, turnDrain, uses } of this.conversations.values()) {
      if (transition) pending.push(transition.done);
      if (turnDrain) pending.push(turnDrain.done);
      pending.push(...uses);
    }
    await Promise.allSettled(pending);
  }
}
