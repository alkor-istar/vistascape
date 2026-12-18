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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Window, WindowContent, WindowHeader } from 'react95';
import styled from 'styled-components';

import { canShareRender, shareRender } from '@/app/shareImage';
import { Button, useDensity, useLayoutModeContext } from '@/app/ui';
import { isTypingTarget } from '@/screens/shared';

import { createGestureRecognizer } from './gestures';
import {
  clampScroll,
  panBoxOf,
  panOffset,
  pinchImageZoom,
  scrollForZoom,
  toggleImageZoom,
  type PanTarget,
} from './imagePan';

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
const Frame = styled.div<{ $fit: boolean; $full?: boolean }>`
  display: flex;
  align-items: ${({ $fit }) => ($fit ? 'center' : 'flex-start')};
  justify-content: ${({ $fit }) => ($fit ? 'center' : 'flex-start')};
  min-width: 240px;
  min-height: 160px;
  max-width: 100%;
  background: ${({ theme }) => theme.app.viewportSurround};
  border: 1px solid ${({ theme }) => theme.app.viewportBorder};
  ${({ $fit, $full }) =>
    $fit
      ? ''
      : `max-height: ${$full ? 'none' : '56vh'};
         overflow: auto;
         cursor: grab;`}
  ${({ $full }) =>
    $full
      ? `flex: 1 1 auto;
         min-height: 0;
         max-width: none;
         width: 100%;
         border: 0;`
      : ''}
  touch-action: none;
`;

const Image = styled.img<{ $fit: boolean; $full?: boolean }>`
  display: block;
  ${({ $fit, $full }) =>
    $fit
      ? `max-width: 100%;
         max-height: ${$full ? '100%' : '56vh'};
         object-fit: contain;`
      : `max-width: none;
         max-height: none;
         flex: none;`}
`;

/** The phone's render result: a full-screen view (plan §4.8). */
const PhoneWrap = styled.section`
  position: fixed;
  inset: 0;
  z-index: 700;
  display: flex;
  flex-direction: column;
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px)
    env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
`;

const PhoneBar = styled.div`
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  background: ${({ theme }) => theme.headerBackground};
  color: ${({ theme }) => theme.headerText};
  font-weight: 600;
`;

const PhoneActions = styled.div`
  flex: none;
  display: flex;
  gap: 8px;
  padding: 8px;

  & > button {
    flex: 1 1 0;
  }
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

const PanGroup = styled.div<{ $pad: boolean }>`
  display: flex;
  gap: 3px;
  ${({ $pad }) =>
    $pad
      ? `
  /* The 5-way corner pad: four corners and the centre, 48 px cells. */
  display: grid;
  grid-template-columns: repeat(3, 48px);
  grid-template-rows: repeat(3, 48px);
  gap: 4px;
  & > [data-pan='top-left'] { grid-area: 1 / 1; }
  & > [data-pan='top-right'] { grid-area: 1 / 3; }
  & > [data-pan='centre'] { grid-area: 2 / 2; }
  & > [data-pan='bottom-left'] { grid-area: 3 / 1; }
  & > [data-pan='bottom-right'] { grid-area: 3 / 3; }
  `
      : ''}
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
  const touchDensity = useDensity() === 'touch';
  // Fit is the default; the renderer starts scaled to fit and Keypad * scales
  // the image (display.md "Shortcuts").
  // `zoom` is null at fit, else the scale over the natural size (1 = 1:1).
  // Keypad * and the scale button toggle fit and 1:1; pinch zooms in between.
  const [zoom, setZoom] = useState<number | null>(null);
  const canShare = useMemo(() => canShareRender(), []);
  const phone = useLayoutModeContext() === 'phone';
  const fit = zoom === null;
  const zoomRef = useRef<number | null>(null);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  /** The scroll to apply once the zoomed layout is in place. */
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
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
        setZoom(toggleImageZoom);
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

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const pending = pendingScroll.current;
    pendingScroll.current = null;
    if (!frame || !pending) return;
    const next = clampScroll(panBoxOf(frame), pending.left, pending.top);
    frame.scrollLeft = next.left;
    frame.scrollTop = next.top;
  }, [zoom]);

  // Touch (Android plan §4.6): one finger pans the 1:1 scroll box, two fingers
  // pinch between fit and 1:1+ (the point under the fingers stays put), a
  // double-tap toggles fit and 1:1. Mouse and pen keep the pointer handlers.
  const [touch] = useState(() => createGestureRecognizer());
  useEffect(() => {
    /** Change the scale, keeping the image point under `client` fixed. */
    const zoomTo = (
      next: number | null,
      client: { x: number; y: number },
      shift = { dx: 0, dy: 0 },
    ) => {
      const frame = frameRef.current;
      const img = imageRef.current;
      const current = zoomRef.current;
      if (!frame || !img || !image) {
        setZoom(next);
        return;
      }
      const frameBox = frame.getBoundingClientRect();
      const imgBox = img.getBoundingClientRect();
      const from = current ?? imgBox.width / image.width;
      const to = next ?? imgBox.width / image.width;
      const anchor = { x: client.x - frameBox.left, y: client.y - frameBox.top };
      // While fit the image is centred, so it sits offset inside the frame.
      const offset =
        current === null
          ? { x: imgBox.left - frameBox.left, y: imgBox.top - frameBox.top }
          : { x: 0, y: 0 };
      if (next !== null) {
        const base = pendingScroll.current ?? { left: frame.scrollLeft, top: frame.scrollTop };
        pendingScroll.current = {
          left: scrollForZoom(base.left, anchor.x, offset.x, from, to) - shift.dx,
          top: scrollForZoom(base.top, anchor.y, offset.y, from, to) - shift.dy,
        };
      }
      zoomRef.current = next;
      setZoom(next);
    };
    touch.setHandlers({
      onDrag: (_point, dx, dy) => {
        const frame = frameRef.current;
        if (!frame || zoomRef.current === null) return;
        const next = clampScroll(panBoxOf(frame), frame.scrollLeft - dx, frame.scrollTop - dy);
        frame.scrollLeft = next.left;
        frame.scrollTop = next.top;
      },
      onPinch: ({ ratio, midpoint, dx, dy }) => {
        const img = imageRef.current;
        if (!img || !image) return;
        const current = zoomRef.current ?? img.getBoundingClientRect().width / image.width;
        const fitScale =
          zoomRef.current === null
            ? current
            : Math.min(1, (frameRef.current?.clientWidth ?? 1) / image.width);
        const next = pinchImageZoom(current, ratio, fitScale);
        if (next === null && zoomRef.current === null) return;
        // The previous midpoint is the anchor; the midpoint's movement pans along.
        zoomTo(next, { x: midpoint.x - dx, y: midpoint.y - dy }, { dx, dy });
      },
      onDoubleTap: (point) => zoomTo(toggleImageZoom(zoomRef.current), point),
    });
  }, [touch, image]);

  if (!open) return null;

  const frameEl = (
    <Frame
      ref={frameRef}
      $full={phone}
      data-testid="image-window-frame"
      data-scale={fit ? 'fit' : zoom === 1 ? '1:1' : `${Math.round((zoom ?? 1) * 100)}%`}
      $fit={fit}
      onPointerDown={(event) => {
        if (touch.pointerDown(event)) {
          event.currentTarget.setPointerCapture?.(event.pointerId);
          return;
        }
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
        if (touch.pointerMove(event)) return;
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
        if (touch.pointerUp(event)) {
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture?.(event.pointerId);
          }
          return;
        }
        if (dragRef.current?.pointerId !== event.pointerId) return;
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }
      }}
      onPointerCancel={(event) => {
        if (touch.pointerCancel(event)) return;
        dragRef.current = null;
      }}
    >
      {image ? (
        <Image
          ref={imageRef}
          src={image.dataUrl}
          alt={`Image ${image.width} by ${image.height}`}
          data-testid="image-window-image"
          $fit={fit}
          {...(fit || !zoom
            ? {}
            : {
                width: Math.round(image.width * zoom),
                height: Math.round(image.height * zoom),
              })}
        />
      ) : (
        <Empty>No image yet — press Render.</Empty>
      )}
    </Frame>
  );

  if (phone) {
    const label = image ? `Render ${image.width}×${image.height}` : 'Render';
    return (
      <PhoneWrap
        data-testid="image-window"
        role="region"
        aria-label="Render result"
        data-panel-focus="image"
        tabIndex={-1}
      >
        <PhoneBar>
          <Button square aria-label="Back" data-testid="render-result-back" onClick={onClose}>
            ←
          </Button>
          <span data-testid="render-result-title">{label}</span>
        </PhoneBar>
        {frameEl}
        <PhoneActions>
          {canShare ? (
            <Button
              data-testid="render-result-share"
              onClick={() => image && void shareRender(image.dataUrl)}
              disabled={!image}
            >
              Share
            </Button>
          ) : null}
          <Button data-testid="render-result-save" onClick={onSavePng} disabled={!image}>
            Save
          </Button>
          <Button
            data-testid="render-result-fit"
            aria-pressed={!fit}
            onClick={() => setZoom(toggleImageZoom)}
            disabled={!image}
          >
            {fit ? 'Fit ⇄ 1:1' : '1:1 ⇄ Fit'}
          </Button>
        </PhoneActions>
        {status ? <Caption role="status">{status}</Caption> : null}
      </PhoneWrap>
    );
  }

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
        {frameEl}
        <Controls>
          <Button
            size="sm"
            aria-label={fit ? 'Show at 1:1' : 'Fit to window'}
            aria-pressed={!fit}
            title="Scale (Keypad *)"
            onClick={() => setZoom(toggleImageZoom)}
            disabled={!image}
          >
            {fit ? '1:1' : 'Fit'}
          </Button>
          {!fit && image ? (
            <PanGroup role="group" aria-label="Pan" $pad={touchDensity} data-testid="image-pan-pad">
              {PAN_BUTTONS.map((button) => (
                <Button
                  key={button.target}
                  data-pan={button.target}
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
            {image
              ? ` · ${fit ? 'Fit' : zoom === 1 ? '1:1' : `${Math.round((zoom ?? 1) * 100)}%`}`
              : ''}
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
          {canShare ? (
            <Button
              onClick={() => image && void shareRender(image.dataUrl)}
              disabled={!image}
              title="Share the picture with another app"
            >
              Share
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
