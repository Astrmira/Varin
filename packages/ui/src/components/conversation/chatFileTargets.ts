import React from 'react';
import type { ResourceFileLocation, VarinResourceReference } from '@varin/application-client';

export interface ChatFileResource { path: string; directory: string; resource?: VarinResourceReference; location?: ResourceFileLocation }
export interface ChatFileTarget {
  path: string;
  directory?: string;
  runtimeKey: string;
  open(): void | Promise<void>;
  quote?(): void | Promise<void>;
  delivery?: { ref: string; download(): Promise<void> };
  desktopPath?: boolean;
  /** Captured by the link's own conversation, including nested retrieval sources. */
  resolve?(): Promise<ChatFileResource>;
}
type ChatFileTargetFactory = (href: string) => ChatFileTarget | null;
export type ChatFileTargetRegistration = ChatFileTarget | ChatFileTargetFactory;
export const ChatFileTargetsContext = React.createContext<Map<HTMLElement, ChatFileTargetRegistration> | null>(null);

export function useChatFileTarget(target: ChatFileTargetRegistration | null) {
  const targets = React.useContext(ChatFileTargetsContext);
  const previous = React.useRef<HTMLElement | null>(null);
  return React.useCallback((element: HTMLElement | null) => {
    if (previous.current) targets?.delete(previous.current);
    previous.current = element;
    if (element && target) targets?.set(element, target);
  }, [targets, target]);
}
