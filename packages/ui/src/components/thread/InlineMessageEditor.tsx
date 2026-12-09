import React from 'react';
import { createPortal } from 'react-dom';
import { isIMECompositionEvent } from '@/lib/ime';

export function InlineMessageEditor({ target, editing, detached, cancel, children }: React.PropsWithChildren<{
  target: HTMLDivElement | null;
  editing: boolean;
  detached: boolean;
  cancel(): boolean;
}>) {
  const inside = React.useRef<PointerEvent | null>(null);
  React.useEffect(() => {
    if (!editing) return;
    const pointerDown = (event: PointerEvent) => {
      // Attachment menus and previews can be React children rendered in a different DOM subtree.
      if (inside.current !== event) cancel();
    };
    const keyDown = (event: KeyboardEvent) => {
      const message = target?.closest('article');
      if (event.key !== 'Escape' || event.defaultPrevented || isIMECompositionEvent(event) || !cancel()) return;
      event.preventDefault();
      if (message) requestAnimationFrame(() => message.querySelector<HTMLButtonElement>('[data-message-edit-action]')?.focus({ preventScroll: true }));
    };
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('keydown', keyDown);
    };
  }, [editing, target, cancel]);

  if (!editing) return children;
  const editor = <div data-inline-message-editor="true"
    onPointerDownCapture={event => { inside.current = event.nativeEvent; }}>
    {children}
  </div>;
  return target ? createPortal(editor, target) : detached ? <div className="chat-input-column">{editor}</div> : null;
}
