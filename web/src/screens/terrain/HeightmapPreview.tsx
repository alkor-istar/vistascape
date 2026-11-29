import { useCallback, useEffect, useRef } from 'react';
import styled from 'styled-components';

import { exportCells, gridRange, type Cell } from '@/scene/terrain';
import { useTerrainRuntime } from '@/scene/terrainRuntime';

const Canvas = styled.canvas<{ $brush: boolean }>`
  display: block;
  width: 100%;
  height: 100%;
  min-height: 120px;
  image-rendering: pixelated;
  cursor: ${({ $brush }) => ($brush ? 'crosshair' : 'default')};
  background: #10140f;
`;

const Empty = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  min-height: 120px;
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
  background: #10140f;
`;

export interface HeightmapPreviewProps {
  /** Called with the cell under the cursor while a brush is active. */
  onBrush?: (cell: Cell) => void;
  /** Called when a drag ends, so a stroke can be applied as one edit. */
  onStrokeEnd?: () => void;
  /** True when a brush tool is armed (shows a crosshair cursor). */
  brushArmed?: boolean;
  className?: string;
}

/**
 * Grayscale heightmap of the current grid: the Manipulation screen's optional
 * inset (T10). The brushes are map modes on the topographic map, but this view
 * stays as a read-anywhere picture of the grid and feeds the same stroke helper
 * (`scene/terrainBrush.ts`) when it is shown. Dark is low, light is high; the
 * border row and column the buffer carries are not drawn (they are not part of
 * the landscape).
 */
export function HeightmapPreview({
  onBrush,
  onStrokeEnd,
  brushArmed = false,
  className,
}: HeightmapPreviewProps) {
  const session = useTerrainRuntime();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);
  const lastCellRef = useRef<string | null>(null);

  const grid = session.grid;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !grid) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    const { width, height } = grid;
    const cells = exportCells(grid);
    const { min, max } = gridRange(grid);
    const span = Math.max(1, max - min);

    const image = context.createImageData(width + 1, height + 1);
    for (let row = 0; row <= height; row += 1) {
      for (let col = 0; col <= width; col += 1) {
        const value = cells[row * (width + 1) + col] ?? 0;
        const shade = Math.round(((value - min) / span) * 255);
        const offset = (row * (width + 1) + col) * 4;
        image.data[offset] = shade;
        image.data[offset + 1] = shade;
        image.data[offset + 2] = shade;
        image.data[offset + 3] = 255;
      }
    }
    canvas.width = width + 1;
    canvas.height = height + 1;
    context.putImageData(image, 0, 0);
  }, [grid]);

  const cellAt = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>): Cell | null => {
      const canvas = canvasRef.current;
      if (!canvas || !grid) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const col = Math.floor(((event.clientX - rect.left) / rect.width) * (grid.width + 1));
      const row = Math.floor(((event.clientY - rect.top) / rect.height) * (grid.height + 1));
      if (col < 0 || col > grid.width || row < 0 || row > grid.height) return null;
      return { col, row };
    },
    [grid],
  );

  const applyBrush = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (!onBrush) return;
      const cell = cellAt(event);
      if (!cell) return;
      // One application per distinct cell: the renderer's brushes fire on
      // cursor movement, not on time (D7 §5).
      const key = `${cell.col},${cell.row}`;
      if (key === lastCellRef.current) return;
      lastCellRef.current = key;
      onBrush(cell);
    },
    [cellAt, onBrush],
  );

  if (!grid) {
    return (
      <Empty className={className} data-testid="heightmap-empty">
        {session.status === 'generating' ? 'Generating…' : 'No landscape yet'}
      </Empty>
    );
  }

  return (
    <Canvas
      ref={canvasRef}
      className={className}
      data-testid="heightmap-preview"
      $brush={brushArmed}
      onPointerDown={(event) => {
        if (!onBrush) return;
        draggingRef.current = true;
        lastCellRef.current = null;
        event.currentTarget.setPointerCapture(event.pointerId);
        applyBrush(event);
      }}
      onPointerMove={(event) => {
        if (draggingRef.current) applyBrush(event);
      }}
      onPointerUp={(event) => {
        draggingRef.current = false;
        lastCellRef.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
        onStrokeEnd?.();
      }}
      onPointerCancel={() => {
        draggingRef.current = false;
        lastCellRef.current = null;
        onStrokeEnd?.();
      }}
    />
  );
}
