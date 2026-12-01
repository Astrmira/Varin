import { create } from 'zustand';
import { useLayoutEffect } from 'react';
import { getRuntimeEndpointGeneration, type GroupPostInput } from '@varin/application-client';
import { useThreadStore } from '@/stores/useThreadStore';
import { useUIStore } from '@/stores/useUIStore';
import { readUnsentComposer, writeUnsentComposer } from '@/stores/utils/unsentComposerStorage';
import { emptyGroupDraft, type GroupDraft, type GroupDraftFile, type GroupQuote } from './botGroupChatModel';

type Draft = { message: GroupDraft; files: GroupDraftFile[]; quote?: GroupQuote; thinking?: GroupPostInput['thinking']; sending?: string; retryId?: string };
type SavedDraft = GroupDraft & { quote?: GroupQuote };
const empty: Draft = { message: emptyGroupDraft, files: [] };
const drafts = create<{ entries: Record<string, Draft> }>(() => ({ entries: {} }));

function restoreDraft(key: string): Pick<Draft, 'message' | 'quote'> | undefined {
  if (!useUIStore.getState().persistChatDraft) return;
  const json = readUnsentComposer(key);
  if (!json) return;
  try {
    const saved = JSON.parse(json) as SavedDraft;
    if (typeof saved.text !== 'string' || !Array.isArray(saved.references)) return;
    const host = getRuntimeEndpointGeneration();
    return { quote: saved.quote, message: { text: saved.text, references: saved.references.map(reference => ({ ...reference, host })) } };
  } catch {
    writeUnsentComposer(key, null);
  }
}

/** An unsent group message belongs to the group on its Host, including while its page is unmounted. */
export function useGroupChatDraft(id: string) {
  const host = useThreadStore(state => state.hostKey);
  const key = JSON.stringify([host, `group:${id}`, 'composer']);
  const value = drafts(state => state.entries[key] ?? empty);
  const read = () => drafts.getState().entries[key] ?? empty;
  useLayoutEffect(() => {
    if (drafts.getState().entries[key]) return;
    const saved = restoreDraft(key);
    if (saved) drafts.setState(state => ({ entries: { ...state.entries, [key]: { ...empty, ...saved } } }));
  }, [key]);
  function write(next: Draft) {
    const current = read();
    if ((next.message !== current.message || next.quote !== current.quote) && useUIStore.getState().persistChatDraft) {
      const { text, references } = next.message;
      const post = next.quote?.post;
      const quote = post ? { post: { id: post.id, author: post.author, text: post.text }, reply: next.quote!.reply } : undefined;
      writeUnsentComposer(key, text.trim() || quote
        ? JSON.stringify({ text, references: references.filter(reference => reference.target.kind === 'group-member'), quote })
        : null);
    }
    drafts.setState(state => {
      const entries = { ...state.entries };
      if (next.message.text || next.files.length || next.quote || next.thinking || next.sending) entries[key] = next;
      else delete entries[key];
      return { entries };
    });
  }
  function edit(change: Partial<Pick<Draft, 'message' | 'files' | 'quote' | 'thinking'>>) {
    const current = read();
    if (!current.sending) write({ ...current, ...change, retryId: undefined });
  }
  return { ...value, edit, snapshot: read,
    begin() {
      const current = read();
      if (current.sending) return null;
      const sending = current.retryId ?? crypto.randomUUID();
      write({ ...current, sending, retryId: sending });
      return sending;
    },
    finish(id: string, sent: boolean) {
      const current = read();
      if (current.sending === id) write(sent ? empty : { ...current, sending: undefined });
    },
    clear() { write(empty); },
  };
}
