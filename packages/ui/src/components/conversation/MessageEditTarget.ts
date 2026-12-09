import { createContext } from 'react';

export const MessageEditTarget = createContext<{
  entryId: string;
  mount(element: HTMLDivElement | null): void;
} | null>(null);
