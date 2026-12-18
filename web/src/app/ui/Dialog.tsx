import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Window, WindowContent, WindowHeader } from 'react95';
import styled, { css } from 'styled-components';

import { useBackEntry } from '@/app/backStack';

import { Button } from './Button';
import { useLayoutModeContext } from './layoutModeContext';
import { BASE_LAYER_Z, isTopLayer, popLayer, pushLayer } from './layers';
import { stackCss } from './Stack';

const Overlay = styled.div<{ $top: boolean; $sheet: boolean }>`
  position: fixed;
  inset: 0;
  z-index: ${BASE_LAYER_Z};
  display: flex;
  align-items: ${({ $top }) => ($top ? 'flex-start' : 'center')};
  padding-top: ${({ $top }) => ($top ? '12vh' : '16px')};
  justify-content: center;
  padding-right: 16px;
  padding-bottom: 16px;
  padding-left: 16px;
  background: ${({ theme }) => theme.app.overlay};
  ${({ $sheet }) =>
    $sheet &&
    css`
      align-items: stretch;
      padding: 0;
    `}
`;

const Shell = styled(Window)<{ $sheet: boolean }>`
  ${stackCss}
  max-width: min(560px, 100%);
  max-height: 100%;
  min-width: 280px;
  ${({ $sheet }) =>
    $sheet &&
    css`
      /* Phone: a full-screen sheet, clear of the system bars. */
      width: 100%;
      max-width: none;
      height: 100%;
      min-width: 0;
      padding-top: env(safe-area-inset-top, 0px);
      padding-bottom: env(safe-area-inset-bottom, 0px);
    `}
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
  /** `top` anchors the window near the top edge (the command palette). */
  placement?: 'center' | 'top';
  className?: string;
}

/**
 * Modal dialog built on react95's `Window` (port-plan §6). Closes on Escape and
 * on a click outside the window; the renderer's screen dialogs map onto this.
 * Dialogs stack, and only the topmost one closes on Escape.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
  footer,
  width,
  placement = 'center',
  className,
}: DialogProps) {
  const titleId = useId();
  const mode = useLayoutModeContext();
  const sheet = mode === 'phone';
  // Touch layouts: the Android Back button closes the dialog (plan §4.4).
  useBackEntry(open && (mode === 'phone' || mode === 'tablet'), onClose);
  const shellRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);

  // Take the top layer for as long as the dialog is open, and lift this
  // overlay above the ones already open. The layer's identity is this
  // instance's id, so a re-render keeps its place in the stack; the z-index is
  // written to the node because the stack is not React state.
  const layerId = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const z = pushLayer(layerId);
    if (overlayRef.current) overlayRef.current.style.zIndex = String(z);
    return () => popLayer(layerId);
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
      $top={placement === 'top' && !sheet}
      $sheet={sheet}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <Shell
        ref={shellRef}
        $sheet={sheet}
        className={className}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={width === undefined || sheet ? undefined : { width }}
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
