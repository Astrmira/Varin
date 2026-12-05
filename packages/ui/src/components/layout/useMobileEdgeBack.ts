import React from 'react';
import { shouldCommitSwipe, SWIPE_DECIDE_PX, SWIPE_MAX_OFF_AXIS_RATIO } from '@/apps/edgeSwipe';

export function useMobileEdgeBack(enabled: boolean, back: () => void) {
  const swipe = React.useRef<{ id: number; x: number; y: number; time: number; toward: 1 | -1 } | undefined>(undefined);
  const clear = () => { swipe.current = undefined; };

  return {
    onTouchStart(event: React.TouchEvent<HTMLElement>) {
      clear();
      const target = event.target as Element;
      if (!enabled || event.touches.length !== 1 || !event.currentTarget.contains(target) ||
        target.closest('[contenteditable], [role="slider"], [role="dialog"], [role="menu"], [role="listbox"], input, textarea, select')) return;
      const touch = event.touches[0]!;
      const edge = event.currentTarget.getBoundingClientRect();
      const toward = touch.clientX - edge.left <= 32 ? 1 : edge.right - touch.clientX <= 32 ? -1 : undefined;
      if (toward) swipe.current = { id: touch.identifier, x: touch.clientX, y: touch.clientY, time: event.timeStamp, toward };
    },
    onTouchCancel: clear,
    onTouchEnd(event: React.TouchEvent<HTMLElement>) {
      const start = swipe.current;
      clear();
      const touch = Array.from(event.changedTouches).find(item => item.identifier === start?.id);
      if (!enabled || !start || !touch || event.touches.length) return;
      const dx = touch.clientX - start.x;
      if (Math.abs(dx) < SWIPE_DECIDE_PX || Math.abs(touch.clientY - start.y) > Math.abs(dx) * SWIPE_MAX_OFF_AXIS_RATIO) return;
      if (shouldCommitSwipe({ dx, velocity: dx / Math.max(1, event.timeStamp - start.time), width: event.currentTarget.clientWidth, toward: start.toward, canSwitch: true })) back();
    },
  };
}
