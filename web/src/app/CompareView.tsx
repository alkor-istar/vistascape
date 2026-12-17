/**
 * Two images with a draggable split (U7). The "before" image shows left of the
 * handle and the "after" image right of it. Drag the handle (or click anywhere
 * on the picture) and use Left/Right (Shift for bigger steps, Home/End for the
 * ends) when the handle has the focus. The split maths lives in `compare.ts`.
 */
import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import styled from 'styled-components';

import { clampSplit, splitFromKey, splitFromPointer, type CompareImage } from './compare';

const Frame = styled.div`
  position: relative;
  width: 100%;
  background: ${({ theme }) => theme.canvas};
  border: 2px solid ${({ theme }) => theme.borderDark};
  overflow: hidden;
  touch-action: none;
  user-select: none;
  cursor: ew-resize;
`;

const Picture = styled.img`
  display: block;
  width: 100%;
  height: auto;
  pointer-events: none;
`;

const Overlay = styled.img<{ $split: number }>`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  clip-path: inset(0 ${({ $split }) => (1 - $split) * 100}% 0 0);
`;

const Handle = styled.div<{ $split: number }>`
  position: absolute;
  top: 0;
  bottom: 0;
  left: ${({ $split }) => $split * 100}%;
  width: 0;
  border-left: 2px solid #fff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6);
  &::after {
    content: '\\2194';
    position: absolute;
    top: 50%;
    left: -11px;
    width: 20px;
    height: 20px;
    margin-top: -10px;
    line-height: 20px;
    text-align: center;
    background: #fff;
    color: #000;
    border-radius: 10px;
    font-size: 13px;
  }
  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.hoverBackground};
    outline-offset: 2px;
  }
`;

const Tag = styled.span<{ $side: 'left' | 'right' }>`
  position: absolute;
  top: 4px;
  ${({ $side }) => ($side === 'left' ? 'left: 4px;' : 'right: 4px;')}
  padding: 1px 6px;
  font-size: 11px;
  color: #fff;
  background: rgba(0, 0, 0, 0.55);
  pointer-events: none;
`;

export interface CompareViewProps {
  before: CompareImage;
  after: CompareImage;
  /** Initial split, 0..1 (default 0.5). */
  initialSplit?: number;
}

export function CompareView({ before, after, initialSplit = 0.5 }: CompareViewProps) {
  const [split, setSplit] = useState(clampSplit(initialSplit));
  const frame = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const moveTo = useCallback((clientX: number) => {
    const rect = frame.current?.getBoundingClientRect();
    if (rect) setSplit(splitFromPointer(clientX, rect));
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    moveTo(event.clientX);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging.current) moveTo(event.clientX);
  };
  const onPointerUp = () => {
    dragging.current = false;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = splitFromKey(split, event.key, event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    setSplit(next);
  };

  return (
    <Frame
      ref={frame}
      data-testid="compare-view"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <Picture src={after.url} alt={after.label} draggable={false} />
      <Overlay src={before.url} alt={before.label} $split={split} draggable={false} />
      <Tag $side="left">{before.label}</Tag>
      <Tag $side="right">{after.label}</Tag>
      <Handle
        role="slider"
        tabIndex={0}
        aria-label="Compare split"
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(split * 100)}
        $split={split}
        onKeyDown={onKeyDown}
      />
    </Frame>
  );
}
