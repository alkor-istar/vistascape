/**
 * The Image window: what the renderer's separate `Image`
 * window shows — the last rendered (or loaded) image with Save PNG / Save
 * JPEG / Copy / Close (display.md, render.md).
 *
 * S11: the image is fitted by default; the Scale toggle (Keypad *) shows it at
 * 1:1 inside a scrolling viewport, with drag panning and the renderer's Pan
 * jumps (Insert / Delete / Home / End / Keypad / — ui.md RENDER_EXIT).
 *
 * It is a floating panel rather than a modal dialog: the renderer keeps the
 * main window usable while the image is up, and the preview keeps flying.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Window, WindowContent, WindowHeader } from 'react95';
import styled from 'styled-components';

import { Button } from '@/app/ui';
import { isTypingTarget } from '@/screens/shared';

import { clampScroll, panBoxOf, panOffset, type PanTarget } from './imagePan';

const Wrap = styled(Window)`
  position: fixed;
  right: 12px;
  bottom: 34px;
  z-index: 700;
  display: flex;
  flex-direction: column;
  max-width: min(70vw, 900px);
  max-height: min(70vh, 700px);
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
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow: auto;
`;

/** The image viewport: centred at fit, a scroll box at 1:1. */
const Frame = styled.div<{ $fit: boolean }>`
  display: flex;
  align-items: ${({ $fit }) => ($fit ? 'center' : 'flex-start')};
  justify-content: ${({ $fit }) => ($fit ? 'center' : 'flex-start')};
  min-width: 240px;
  min-height: 160px;
  max-width: 100%;
  background: ${({ theme }) => theme.app.viewportSurround};
  border: 1px solid ${({ theme }) => theme.app.viewportBorder};
  ${({ $fit }) =>
    $fit
      ? ''
      : `max-height: 56vh;
         overflow: auto;
         cursor: grab;
         touch-action: none;`}
`;

const Image = styled.img<{ $fit: boolean }>`
  display: block;
  ${({ $fit }) =>
    $fit
      ? `max-width: 100%;
         max-height: 56vh;
         object-fit: contain;`
      : `max-width: none;
         max-height: none;
         flex: none;`}
`;

const Empty = styled.p`
  margin: 0;
  padding: 24px;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Footer = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`;

const Controls = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`;

const PanGroup = styled.div`
  display: flex;
  gap: 3px;
`;

const Caption = styled.span`
  flex: 1 1 auto;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

/** The renderer's Pan keys (ui.md RENDER_EXIT). */
const PAN_KEYS: Readonly<Record<string, PanTarget>> = {
  Insert: 'top-left',
  Delete: 'bottom-left',
  Home: 'top-right',
  End: 'bottom-right',
  '/': 'centre',
};

/** The pan buttons, in the renderer's Pan-menu order. */
const PAN_BUTTONS: readonly { target: PanTarget; label: string; glyph: string }[] = [
  { target: 'top-left', label: 'Pan top left', glyph: '↖' },
  { target: 'bottom-left', label: 'Pan bottom left', glyph: '↙' },
  { target: 'top-right', label: 'Pan top right', glyph: '↗' },
  { target: 'bottom-right', label: 'Pan bottom right', glyph: '↘' },
  { target: 'centre', label: 'Pan centre', glyph: '•' },
];

interface PanDrag {
  pointerId: number;
  x: number;
  y: number;
  left: number;
  top: number;
}

export interface ImageWindowProps {
  open: boolean;
  /** The image to show, or null before anything was rendered or loaded. */
  image: { width: number; height: number; dataUrl: string } | null;
  /** Status line under the image (copy/save results and failures). */
  status?: string | null;
  onClose: () => void;
  onSavePng: () => void;
  onSaveJpeg: () => void;
  onSaveBmp: () => void;
  onSaveTarga: () => void;
  /** 16-bit PNG and OpenEXR saves (the Enhanced HDR frame); both omitted hides the buttons. */
  onSavePng16?: () => void;
  onSaveExr?: () => void;
  /** Why the two HDR saves are unavailable, or null when they can run. */
  hdrDisabledReason?: string | null;
  onCopy: () => void;
}

/** The result window; renders nothing while `open` is false. */
export function ImageWindow({
  open,
  image,
  status,
  onClose,
  onSavePng,
  onSaveJpeg,
  onSaveBmp,
  onSaveTarga,
  onSavePng16,
  onSaveExr,
  hdrDisabledReason,
  onCopy,
}: ImageWindowProps) {
  // Fit is the default; the renderer starts scaled to fit and Keypad * scales
  // the image (display.md "Shortcuts").
  const [fit, setFit] = useState(true);
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<PanDrag | null>(null);

  const jumpTo = useCallback((target: PanTarget) => {
    const frame = frameRef.current;
    if (!frame) return;
    const offset = panOffset(panBoxOf(frame), target);
    frame.scrollLeft = offset.left;
    frame.scrollTop = offset.top;
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (isTypingTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // Scale: Keypad * (a plain `*`; Shift+8 is left to the browser).
      if (event.key === '*' && !event.shiftKey) {
        event.preventDefault();
        setFit((value) => !value);
        return;
      }
      // Pan jumps only do something at 1:1 (the renderer's Pan menu).
      if (fit) return;
      const target = PAN_KEYS[event.key];
      if (target) {
        event.preventDefault();
        jumpTo(target);
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, fit, jumpTo]);

  // Fit mode has nothing to scroll: drop the 1:1 offset so returning to 1:1
  // starts at the image's top-left corner again.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !fit) return;
    frame.scrollLeft = 0;
    frame.scrollTop = 0;
  }, [fit, image]);

  if (!open) return null;

  return (
    <Wrap
      data-testid="image-window"
      role="region"
      aria-label="Image window"
      data-panel-focus="image"
      tabIndex={-1}
    >
      <Header active>
        <Title>Image</Title>
        <Button size="sm" square aria-label="Close image window" onClick={onClose}>
          ✕
        </Button>
      </Header>
      <Body>
        <Frame
          ref={frameRef}
          data-testid="image-window-frame"
          data-scale={fit ? 'fit' : '1:1'}
          $fit={fit}
          onPointerDown={(event) => {
            if (fit) return;
            dragRef.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              left: event.currentTarget.scrollLeft,
              top: event.currentTarget.scrollTop,
            };
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            const next = clampScroll(
              panBoxOf(event.currentTarget),
              drag.left - (event.clientX - drag.x),
              drag.top - (event.clientY - drag.y),
            );
            event.currentTarget.scrollLeft = next.left;
            event.currentTarget.scrollTop = next.top;
          }}
          onPointerUp={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            dragRef.current = null;
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              event.currentTarget.releasePointerCapture?.(event.pointerId);
            }
          }}
          onPointerCancel={() => {
            dragRef.current = null;
          }}
        >
          {image ? (
            <Image
              src={image.dataUrl}
              alt={`Image ${image.width} by ${image.height}`}
              data-testid="image-window-image"
              $fit={fit}
              {...(fit ? {} : { width: image.width, height: image.height })}
            />
          ) : (
            <Empty>No image yet — press Render.</Empty>
          )}
        </Frame>
        <Controls>
          <Button
            size="sm"
            aria-label={fit ? 'Show at 1:1' : 'Fit to window'}
            aria-pressed={!fit}
            title="Scale (Keypad *)"
            onClick={() => setFit((value) => !value)}
            disabled={!image}
          >
            {fit ? '1:1' : 'Fit'}
          </Button>
          {!fit && image ? (
            <PanGroup role="group" aria-label="Pan">
              {PAN_BUTTONS.map((button) => (
                <Button
                  key={button.target}
                  size="sm"
                  square
                  aria-label={button.label}
                  onClick={() => jumpTo(button.target)}
                >
                  {button.glyph}
                </Button>
              ))}
            </PanGroup>
          ) : null}
        </Controls>
        <Footer>
          <Caption title={status ?? undefined}>
            {image ? `${image.width} × ${image.height}` : ''}
            {image ? ` · ${fit ? 'Fit' : '1:1'}` : ''}
            {status ? ` · ${status}` : ''}
          </Caption>
          <Button onClick={onSavePng} disabled={!image}>
            Save PNG
          </Button>
          <Button onClick={onSaveJpeg} disabled={!image}>
            Save JPEG
          </Button>
          <Button onClick={onSaveBmp} disabled={!image}>
            Save BMP
          </Button>
          <Button onClick={onSaveTarga} disabled={!image}>
            Save Targa
          </Button>
          {onSavePng16 ? (
            <Button
              onClick={onSavePng16}
              disabled={!image || Boolean(hdrDisabledReason)}
              title={hdrDisabledReason ?? 'Save the display image as a 16-bit PNG'}
            >
              Save PNG16
            </Button>
          ) : null}
          {onSaveExr ? (
            <Button
              onClick={onSaveExr}
              disabled={!image || Boolean(hdrDisabledReason)}
              title={hdrDisabledReason ?? 'Save the scene-linear frame as OpenEXR'}
            >
              Save EXR
            </Button>
          ) : null}
          <Button onClick={onCopy} disabled={!image}>
            Copy
          </Button>
          <Button onClick={onClose}>Close</Button>
        </Footer>
      </Body>
    </Wrap>
  );
}
