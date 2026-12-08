import React from 'react';
import type { LegendListRef } from '@legendapp/list/react';

export interface TimelineEarlierHistory {
  available: boolean;
  loading: boolean;
  error?: string | undefined;
  latencyMs: number;
  load(retry?: boolean): Promise<void>;
}

export function useTimelineHistoryPrefetch(list: React.RefObject<LegendListRef | null>,
  loaded: React.RefObject<boolean>, history: TimelineEarlierHistory | undefined) {
  const currentHistory = React.useRef(history);
  currentHistory.current = history;
  const frame = React.useRef<number | null>(null);
  const sample = React.useRef({ top: 0, time: 0, upward: 0 });

  const recordHistoryScroll = React.useCallback((top: number) => {
    const previous = sample.current;
    const time = performance.now();
    const upward = previous.time && time > previous.time ? Math.max(0, (previous.top - top) / (time - previous.time)) : 0;
    sample.current = { top, time, upward };
    return previous.top;
  }, []);

  const scheduleHistoryPrefetch = React.useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (!loaded.current) return;
      const state = list.current?.getState();
      const history = currentHistory.current;
      if (!state || !history?.available || history.loading || history.error) return;
      // Leave room for one viewport plus the distance the user can scroll during the read.
      if (state.scroll <= state.scrollLength + sample.current.upward * history.latencyMs) void history.load();
    });
  }, [list, loaded]);

  React.useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  return { recordHistoryScroll, scheduleHistoryPrefetch };
}
