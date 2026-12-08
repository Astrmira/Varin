import { useTimelinePresentation } from './ConversationContext';
export function EntryExtras({ itemId, hideImages }: { itemId?: string; hideImages?: boolean }) {
  const context = useTimelinePresentation();
  return itemId ? context?.renderExtras?.(itemId, { hideImages }) : null;
}
