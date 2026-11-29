/**
 * Installs the global shortcut registry once (S2). `App` hands it the action
 * map (the same ids the menu actions use) and a context getter that runs at
 * keydown time, so shortcuts see the live scene history instead of a stale
 * render closure.
 *
 * Local shortcuts (NumberField, Dialog, the viewport, the topo map, …) keep
 * their own handlers; the dispatcher only considers `GLOBAL_SHORTCUTS`, so
 * nothing fires twice.
 */
import { useEffect, useRef } from 'react';

import { resolveShortcut, type ShortcutContext } from './shortcuts';

export type ShortcutHandlers = Readonly<Record<string, () => void>>;

export function useGlobalShortcuts(
  handlers: ShortcutHandlers,
  context?: () => ShortcutContext,
): void {
  const handlersRef = useRef(handlers);
  const contextRef = useRef(context);

  // Refresh the closures after every commit, so the document listener (bound
  // once) always calls the current handlers without rebinding on each render.
  useEffect(() => {
    handlersRef.current = handlers;
    contextRef.current = context;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = resolveShortcut(event, contextRef.current?.());
      if (!shortcut?.action) return;
      event.preventDefault();
      handlersRef.current[shortcut.action]?.();
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);
}
