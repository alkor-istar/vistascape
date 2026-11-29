import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styled from 'styled-components';

/**
 * The 3D viewport is mounted exactly once and moved between layout positions by
 * re-parenting its DOM host, not by rendering it in a different place in the
 * React tree: a second React position would unmount it, and with it the canvas's
 * WebGL context, its textures and buffers.
 *
 * `ViewportHost` creates one detached host element and portals the single
 * `<Viewport />` into it for the whole session. Every place that may show the
 * viewport renders an empty `<ViewportSlot />`; the slot's ref appends the host,
 * so the centre workspace, the sidebar (swapped) and the narrow drawer all show
 * the same canvas. A slot that goes away only takes the host out of the
 * document — VistaScapeal keeps it, and the viewport component, alive.
 *
 * Because the viewport component never remounts, its effects do not re-run: the
 * preview loop and its suspension binding stay bound, the renderer is not
 * re-created, and the canvas's `ResizeObserver` only reports the new size once
 * when the slot changes (or detaches).
 */
const HostContext = createContext<HTMLDivElement | null>(null);

export interface ViewportHostProps {
  /** The single `<Viewport />` element, created once by the shell. */
  viewport: ReactNode;
  children: ReactNode;
}

export function ViewportHost({ viewport, children }: ViewportHostProps) {
  const [host] = useState<HTMLDivElement>(() => {
    const element = document.createElement('div');
    // A filling flex column, so the viewport's own `flex: 1 1 auto` pane takes
    // the slot's whole size.
    element.style.display = 'flex';
    element.style.flexDirection = 'column';
    element.style.minWidth = '0';
    element.style.minHeight = '0';
    element.style.width = '100%';
    element.style.height = '100%';
    element.dataset.viewportHost = '';
    return element;
  });

  return (
    <HostContext.Provider value={host}>
      {children}
      {createPortal(viewport, host)}
    </HostContext.Provider>
  );
}

/** An empty, laid-out place that hosts the single 3D viewport. */
export function ViewportSlot() {
  const host = useContext(HostContext);
  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      // The slot only unmounts when no layout position shows the viewport (the
      // narrow drawer is closed): the host travels with it and stays mounted.
      if (element && host) element.appendChild(host);
    },
    [host],
  );
  return <Slot ref={attach} data-testid="viewport-slot" data-panel-focus="view" tabIndex={-1} />;
}

const Slot = styled.div`
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
`;
