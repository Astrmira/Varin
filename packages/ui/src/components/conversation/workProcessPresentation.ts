import { createContext, type ReactNode } from 'react';
import { documentMotionLevel } from '@/lib/motion/preference';
import type { ToolDisplayStatus } from './toolInvocation';

export const WorkActions = createContext<ReactNode>(null);
export const WorkRail = createContext(false);
export const WorkPanelContent = createContext(false);
export const ToolStepPresentation = createContext<{
  callId: string; failure?: string; raw: ReactNode; status: ToolDisplayStatus; media?: ReactNode;
} | null>(null);

export function workCardId(callId: string) { return `conversation-card:${callId}`; }

export function revealWorkCard(id: string): boolean {
  const card = document.getElementById(id);
  if (!card) return false;
  const animated = documentMotionLevel() === 'full';
  card.scrollIntoView?.({ block: 'nearest', behavior: animated ? 'smooth' : 'instant' });
  card.focus({ preventScroll: true });
  if (animated) card.animate?.([{ boxShadow: '0 0 0 2px var(--ring)' }, { boxShadow: '0 0 0 0 transparent' }], 1000);
  return true;
}

export const DelegationBatchContext = createContext(false);
