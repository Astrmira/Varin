import { createContext } from 'react';

export const MessageEditTarget = createContext<{
  entryId: string;
  ready: boolean;
  mount(element: HTMLDivElement | null): void;
} | null>(null);
