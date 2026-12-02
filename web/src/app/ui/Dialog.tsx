import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Button, Window, WindowContent, WindowHeader } from 'react95';
import styled from 'styled-components';

import { stackCss } from './Stack';

/**
 * The open dialogs, bottom to top. A dialog nested in another one (the texture
 * gallery over the texture picker) must not let one Escape keypress or one
 * outside click reach both, so only the top layer reacts to them.
 */
const layers: string[] = [];

/** The z-index of the bottom layer; each further layer sits `LAYER_STEP` above. */
const BASE_LAYER_Z = 900;
const LAYER_STEP = 20;

function isTopLayer(id: string): boolean {
  return layers[layers.length - 1] === id;
}

const Overlay = styled.div`
  position: fixed;
  inset: 0;
  z-index: ${BASE_LAYER_Z};
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: ${({ theme }) => theme.app.overlay};
`;

const Shell = styled(Window)`
  ${stackCss}
  max-width: min(560px, 100%);
  max-height: 100%;
  min-width: 280px;
`;

const Header = styled(WindowHeader)`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
`;

const Title = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Body = styled(WindowContent)`
  overflow: auto;
  min-height: 0;
`;

const Footer = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  padding-top: 10px;
`;

export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Buttons rendered bottom-right (e.g. OK / Cancel). */
  footer?: ReactNode;
  width?: number | string;
  className?: string;
}

/**
 * Modal dialog built on react95's `Window` (port-plan §6). Closes on Escape and
 * on a click outside the window; the renderer's screen dialogs map onto this.
 * Dialogs stack, and only the topmost one closes on Escape.
 */
export function Dialog({ open, title, onClose, children, footer, width, className }: DialogProps) {
  const titleId = useId();
  const shellRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);

  // Take the top layer for as long as the dialog is open, and lift this
  // overlay above the ones already open. The layer's identity is this
  // instance's id, so a re-render keeps its place in the stack; the z-index is
  // written to the node because the stack is not React state.
  const layerId = useId();
  useLayoutEffect(() => {
    if (!open) return;
    layers.push(layerId);
    if (overlayRef.current) {
      overlayRef.current.style.zIndex = String(BASE_LAYER_Z + (layers.length - 1) * LAYER_STEP);
    }
    return () => {
      const index = layers.indexOf(layerId);
      if (index >= 0) layers.splice(index, 1);
    };
  }, [open, layerId]);

  // A layout effect, not a passive one: the render progress dialog's close is
  // Cancel, and an Escape pressed in the first task after the dialog opens (the
  // renderer's polled readback yields immediately) must not fall between the
  // dialog entering the DOM and its listener being installed. Escape during a
  // final render is exactly that case (R7).
  useLayoutEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopLayer(layerId)) {
        event.stopPropagation();
        onClose();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, layerId]);

  if (!open) return null;

  return (
    <Overlay
      ref={overlayRef}
      data-testid="dialog-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <Shell
        ref={shellRef}
        className={className}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={width === undefined ? undefined : { width }}
      >
        <Header active>
          <Title id={titleId}>{title}</Title>
          <Button size="sm" square aria-label="Close dialog" onClick={onClose}>
            ✕
          </Button>
        </Header>
        <Body>
          {children}
          {footer ? <Footer>{footer}</Footer> : null}
        </Body>
      </Shell>
    </Overlay>
  );
}
