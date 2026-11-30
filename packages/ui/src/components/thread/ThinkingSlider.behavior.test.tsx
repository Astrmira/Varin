import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import { ThinkingSlider } from './ThinkingSlider';

vi.mock('@/components/icon/Icon', () => ({ Icon: () => null }));
vi.mock('@/hooks/usePrefersReducedMotion', () => ({ useMotionLevel: () => 'off' }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('./thinking-light', () => ({ createThinkingLight: () => null }));

it('commits a changed stop only on release and skips a drag back to the current stop', async () => {
  const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
  for (const [name, value] of Object.entries({ document, window, HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (): number => 1, cancelAnimationFrame: (): void => {} })) vi.stubGlobal(name, value);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const choose = vi.fn();
  try {
    await act(async () => root.render(<ThinkingSlider label="Thinking" value="off"
      stops={[{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }]} onSelect={choose} />));
    const track = container.querySelector<HTMLDivElement>('[role="slider"]')!;
    track.getBoundingClientRect = () => ({ left: 0, width: 280 }) as DOMRect;
    track.setPointerCapture = vi.fn();
    track.hasPointerCapture = () => true;
    track.releasePointerCapture = vi.fn();
    const pointer = (type: string, x: number) => act(async () => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, button: 0, clientX: x });
      track.dispatchEvent(event);
    });

    await pointer('pointerdown', 15);
    await pointer('pointermove', 265);
    expect(track.getAttribute('aria-valuetext')).toBe('High');
    expect(choose).not.toHaveBeenCalled();
    await pointer('pointerup', 22);
    expect(track.getAttribute('aria-valuetext')).toBe('Off');
    expect(choose).not.toHaveBeenCalled();

    await pointer('pointerdown', 15);
    await pointer('pointermove', 265);
    await pointer('pointerup', 265);
    expect(choose).toHaveBeenCalledExactlyOnceWith('high');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
