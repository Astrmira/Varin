import React from 'react';
import type { ThreadSnapshot } from '@varin/application-client';
import { springTiming } from '@/lib/motion/tokens';
import { getChatTimelineReadingGap } from './chatTimelineScrollState';

type Source = { right: number; top: number };
type Transfer = { sessionId: string; source: Source; inputId?: string; shown?: boolean; animation?: Animation };

export const MessageHandoffContext = React.createContext<{
  handoff: MessageHandoff;
  previewKey?: string;
  previewEntryId?: string;
} | null>(null);

/** The preview and its history entry share a single animation. */
export class MessageHandoff {
  private root: HTMLElement | null = null;
  private sessionId: string | null = null;
  private runtimeKey = '';
  private enabled = false;
  private transfers = new Map<string, Transfer>();
  private previous?: ThreadSnapshot;

  setRoot = (root: HTMLElement | null): void => { this.root = root; };

  select(runtimeKey: string, sessionId: string | null, enabled: boolean, reduced: boolean): void {
    if (this.runtimeKey !== runtimeKey || this.sessionId !== sessionId) {
      for (const [key, transfer] of this.transfers) {
        if (this.runtimeKey !== runtimeKey || transfer.sessionId !== sessionId) this.cancelSubmission(key);
      }
      this.previous = undefined;
    }
    this.runtimeKey = runtimeKey;
    this.sessionId = sessionId;
    this.enabled = enabled && !reduced;
    if (!this.enabled) this.clear();
  }

  captureDraft(): Source | null {
    return this.capture(this.root?.querySelector<HTMLElement>('[data-conversation-composer-input-frame]'));
  }

  submit(key: string, sessionId: string, source: Source | null): void {
    if (this.enabled && source && !this.transfers.has(key)) this.transfers.set(key, { sessionId, source });
  }

  cancelSubmission(key: string): void {
    this.transfers.get(key)?.animation?.cancel();
    this.transfers.delete(key);
  }

  accepted(key: string, inputId: string): void {
    const transfer = this.transfers.get(key);
    if (!transfer) return;
    if (transfer.shown && !transfer.animation) this.transfers.delete(key);
    else transfer.inputId = inputId;
  }

  observe(next: ThreadSnapshot): void {
    const previous = this.previous;
    this.previous = next;
    if (!this.enabled || !this.sessionId || !previous) return;
    for (const input of previous.inputs) {
      if (input.state !== 'queued' || !next.inputs.some(current => current.id === input.id && current.state === 'delivered')) continue;
      const row = this.root?.querySelector<HTMLElement>(`[data-queued-input="${CSS.escape(input.id)}"]`);
      const source = this.capture(row);
      if (source) this.transfers.set(`queue:${input.id}`, { sessionId: this.sessionId, source, inputId: input.id });
    }
  }

  arrive(target: HTMLElement, submissionKey?: string, inputId?: string): void {
    if (!this.enabled) return;
    const key = submissionKey ?? (inputId ? [...this.transfers].find(([, transfer]) => transfer.inputId === inputId)?.[0] : undefined);
    if (!key) return;
    const transfer = this.transfers.get(key);
    if (!transfer || transfer.sessionId !== this.sessionId) return;
    if (inputId) transfer.inputId = inputId;
    if (transfer.animation) {
      const effect = transfer.animation.effect as KeyframeEffect | null;
      if (effect && effect.target !== target) effect.target = target;
      return;
    }
    if (transfer.shown) return;
    transfer.shown = true;
    const source = transfer.source;
    const rect = target.getBoundingClientRect();
    const viewport = target.closest<HTMLElement>('[data-conversation-timeline], [data-conversation-draft-viewport]')?.getBoundingClientRect();
    if (!viewport || !rect.height || typeof target.animate !== 'function'
      || rect.bottom <= viewport.top || rect.top > viewport.bottom + getChatTimelineReadingGap(viewport.height)) {
      if (transfer.inputId) this.transfers.delete(key);
      return;
    }
    const animation = target.animate([
      { transform: `translate3d(${source.right - rect.right}px, ${source.top - rect.top}px, 0)` },
      { transform: 'translate3d(0, 0, 0)' },
    ], springTiming('glide'));
    transfer.animation = animation;
    animation.onfinish = () => {
      transfer.animation = undefined;
      if (transfer.inputId && this.transfers.get(key) === transfer) this.transfers.delete(key);
    };
  }

  dispose(): void {
    this.clear();
    this.previous = undefined;
    this.setRoot(null);
  }

  private clear(): void {
    for (const key of this.transfers.keys()) this.cancelSubmission(key);
  }

  private capture(element?: HTMLElement | null): Source | null {
    if (!element?.isConnected || !this.enabled || element.closest('[inert], [data-varin-workbench-shell-staging]')) return null;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= window.innerHeight) return null;
    return { right: rect.right, top: Math.max(0, rect.top) };
  }
}
