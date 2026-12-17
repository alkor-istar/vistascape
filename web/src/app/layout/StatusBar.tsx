import { ProgressBar } from 'react95';
import styled from 'styled-components';

import type { KernelState } from '@/app/useKernel';
import type { ThemeMode } from '@/app/theme';
import { useColorMaps } from '@/scene/colorMaps';
import { describeGeo, formatLatLon, latLonAt } from '@/scene/geo';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import type { ViewportSize } from './Viewport';

const Bar = styled.footer`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  row-gap: 2px;
  flex: none;
  padding: 2px 6px;
  background: ${({ theme }) => theme.app.statusBackground};
  border-top: 1px solid ${({ theme }) => theme.borderLight};
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
  min-height: 24px;
`;

const Cell = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Message = styled(Cell)`
  flex: 1 1 auto;
  color: ${({ theme }) => theme.canvasText};

  /* A phone-sized bar gives the message its own row, so it stays readable. */
  @media (max-width: 600px) {
    flex-basis: 100%;
  }
`;

/** The view size repeats the 3D view's own overlay; hide it when space is tight. */
const ViewCell = styled(Cell)`
  @media (max-width: 600px) {
    display: none;
  }
`;

/** The theme is also the header's theme button; hide the readout when tight. */
const ThemeCell = styled(Cell)`
  @media (max-width: 600px) {
    display: none;
  }
`;

const Progress = styled.div`
  flex: none;
  width: 120px;
`;

/** The topo map's cursor readout keeps its column width, so nothing jumps. */
const Cursor = styled(Cell)`
  flex: none;
  min-width: 17ch;
  white-space: pre;
  font-variant-numeric: tabular-nums;
`;

const ErrorCell = styled(Cell)`
  flex: 0 1 auto;
  color: ${({ theme }) => theme.canvasText};
  font-weight: bold;
`;

const Divider = styled.span`
  flex: none;
  width: 1px;
  align-self: stretch;
  background: ${({ theme }) => theme.borderDark};
  opacity: 0.5;
`;

export interface StatusBarProps {
  message: string;
  /** 0–100, or null when idle. */
  progress: number | null;
  viewport: ViewportSize;
  kernel: KernelState;
  themeMode: ThemeMode;
}

/** Bottom status bar: message · progress · cursor/size · kernel version. */
export function StatusBar({ message, progress, viewport, kernel, themeMode }: StatusBarProps) {
  const cursor = useUiStore((state) => state.topoCursor);
  const colorMaps = useColorMaps();
  // Real-world location of an imported DEM (U9): the extent's centre, or the
  // point under the topo cursor.
  const geo = useSceneStore((state) => state.document.geo);
  const gridSize = useSceneStore((state) => state.document.settings.grid_size);
  const gridSpacing = useSceneStore((state) => state.document.settings.grid_spacing);
  const cursorGeo =
    geo && cursor
      ? latLonAt(geo, { grid_size: gridSize, grid_spacing: gridSpacing }, cursor.x, cursor.y)
      : null;
  const kernelLabel =
    kernel.status === 'ready'
      ? `kernel ${kernel.version}`
      : kernel.status === 'error'
        ? `kernel error: ${kernel.error ?? 'unknown'}`
        : 'kernel starting…';

  return (
    <Bar role="status" aria-live="polite">
      <Message title={message}>{message}</Message>
      {progress === null ? null : (
        <Progress>
          <ProgressBar value={progress} hideValue aria-label="Progress" />
        </Progress>
      )}
      {colorMaps.status === 'error' ? (
        <>
          <Divider aria-hidden />
          <ErrorCell data-testid="status-colormaps" title={colorMaps.error ?? undefined}>
            colour maps failed: {colorMaps.error ?? 'unknown error'}
          </ErrorCell>
        </>
      ) : null}
      <Divider aria-hidden />
      <ViewCell data-testid="status-viewport">
        view {viewport.width}×{viewport.height} @ {viewport.dpr}x
      </ViewCell>
      <Divider aria-hidden />
      <Cursor data-testid="status-cursor" title="Topo map cursor: X, Y and terrain elevation">
        {cursor
          ? `X ${Math.round(cursor.x)}  Y ${Math.round(cursor.y)}  Z ${Math.round(cursor.elevation)} m`
          : 'cursor —'}
      </Cursor>
      {geo ? (
        <>
          <Divider aria-hidden />
          <Cell
            data-testid="status-geo"
            title={`Location of the imported DEM: ${describeGeo(geo)}`}
          >
            {cursorGeo
              ? formatLatLon(cursorGeo.lat, cursorGeo.lon)
              : formatLatLon(geo.lat, geo.lon)}
          </Cell>
        </>
      ) : null}
      <Divider aria-hidden />
      <ThemeCell title={`Theme: ${themeMode}`}>theme {themeMode}</ThemeCell>
      <Divider aria-hidden />
      <Cell data-testid="status-kernel">{kernelLabel}</Cell>
    </Bar>
  );
}
