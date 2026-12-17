/**
 * A slot swatch drawn by the real renderer (see `previewQueue.ts`): the lit
 * dome for ground, a flat patch for water, a gradient chip for sky slots.
 * Until the first patch lands (or when no preview is mounted) it shows the
 * slot's flat colour, so the list never has holes.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import styled from 'styled-components';
import { create } from 'zustand';

import { useFeatureSettings } from '@/app/featureSettings';
import { rgbToHex } from '@/scene/colourSpace';
import { selectDocument, useSceneStore } from '@/scene/store';

import { getPreviewQueue, patchStamp, type PatchMode } from './previewQueue';

interface PatchModeState {
  mode: PatchMode;
  setMode: (mode: PatchMode) => void;
}

/** The Classic/Enhanced choice shared by every swatch in the panel. */
export const usePatchMode = create<PatchModeState>((set) => ({
  mode: 'classic',
  setMode: (mode) => set({ mode }),
}));

const Frame = styled.span<{ $size: number }>`
  position: relative;
  flex: none;
  display: inline-block;
  width: ${({ $size }) => $size}px;
  height: ${({ $size }) => $size}px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  box-sizing: content-box;

  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    image-rendering: auto;
  }
`;

export interface MaterialPreviewProps {
  slot: number;
  /** CSS size in pixels (the patch itself is 96 x 96). */
  size?: number;
  /** Override the shared Classic/Enhanced choice. */
  mode?: PatchMode;
  label?: string;
}

export function MaterialPreview({ slot, size = 20, mode, label }: MaterialPreviewProps) {
  const shared = usePatchMode((state) => state.mode);
  const effective = mode ?? shared;
  const document = useSceneStore(selectDocument);
  const features = useFeatureSettings();
  const queue = getPreviewQueue();
  const version = useSyncExternalStore(queue.subscribe, queue.getVersion);
  const canvas = useRef<HTMLCanvasElement | null>(null);

  const featureKey = `${effective}:${features.enhanced ? 1 : 0}:${JSON.stringify(features.toggles)}`;
  const stamp = patchStamp(document, slot, featureKey);
  const rgb = document.colours.slots[slot]?.rgb ?? [0, 0, 0];

  useEffect(() => {
    queue.request(slot, effective, stamp);
    // The preview may not be mounted yet (or not ready): retry while work is queued.
    const timer = window.setInterval(() => {
      if (queue.pendingCount() > 0) queue.nudge();
    }, 500);
    return () => window.clearInterval(timer);
  }, [queue, slot, effective, stamp]);

  const bitmap = queue.get(slot, effective);
  useEffect(() => {
    const element = canvas.current;
    if (!element || !bitmap) return;
    const context = element.getContext('2d');
    if (!context) return;
    element.width = bitmap.width;
    element.height = bitmap.height;
    context.drawImage(bitmap, 0, 0);
  }, [bitmap, version]);

  return (
    <Frame
      $size={size}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={bitmap ? undefined : { background: rgbToHex(rgb) }}
    >
      {bitmap ? <canvas ref={canvas} aria-hidden /> : null}
    </Frame>
  );
}
