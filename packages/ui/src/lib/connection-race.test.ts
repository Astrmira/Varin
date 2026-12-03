import { expect, it, vi } from 'vitest';
import { raceConnectionProbes } from './connection-race';

it('connects through the relay while a direct probe is pending and releases a late result', async () => {
  vi.useFakeTimers();
  try {
    let resolveDirect: (connection: string) => void = () => undefined;
    const direct = new Promise<string>(resolve => { resolveDirect = resolve; });
    const release = vi.fn();
    const fallback = vi.fn(async () => 'relay');
    const race = raceConnectionProbes([{ run: () => direct, release }], [{ run: fallback }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(fallback).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await race).toBe('relay');
    resolveDirect('direct');
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledWith('direct');
  } finally {
    vi.useRealTimers();
  }
});
