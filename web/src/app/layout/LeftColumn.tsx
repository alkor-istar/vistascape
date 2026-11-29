import { Button, Toolbar } from 'react95';
import styled from 'styled-components';
import { useShallow } from 'zustand/react/shallow';

import { TopoMap } from '@/app/layout/TopoMap';
import { ViewportSlot } from '@/app/layout/ViewportHost';
import { Panel, Stack } from '@/app/ui';
import { selectSceneInfo, useSceneStore } from '@/scene/store';

const SwapRow = styled.div`
  flex: none;
`;

const Info = styled.dl`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px 8px;
  margin: 0;
  font-size: 12px;

  dt {
    color: ${({ theme }) => theme.app.textMuted};
  }

  dd {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
`;

const ToolbarRow = styled(Toolbar)`
  justify-content: stretch;
`;

/**
 * The scene summary owns a fixed slice of the column so the map/viewport above
 * it gets the rest; the body scrolls if the column is too short.
 */
const ScenePanel = styled(Panel)`
  flex: 0 0 300px;
  min-height: 0;
`;

export interface LeftColumnProps {
  onRender: () => void;
  renderDisabled?: boolean;
  /** True when the 3D viewport occupies the sidebar and the topo map the centre. */
  swapped: boolean;
  onSwap: () => void;
}

/**
 * Left column: topographic map (or, when swapped, a slot for the single 3D
 * viewport) over the scene summary, with the Swap views and Render buttons
 * below. `grow` lets the same element fill the narrow-layout drawer.
 */
export function LeftColumn({ onRender, renderDisabled = false, swapped, onSwap }: LeftColumnProps) {
  const info = useSceneStore(useShallow(selectSceneInfo));
  const elevation =
    info.minElevation !== null && info.maxElevation !== null
      ? `${info.minElevation} … ${info.maxElevation} m`
      : '—';

  return (
    <Stack gap={6} grow>
      {/* Holds whichever view currently lives in the sidebar (topo map or the
          viewport slot; the viewport itself is rendered once by the shell). */}
      <Stack grow fill gap={0}>
        {swapped ? <ViewportSlot /> : <TopoMap />}
      </Stack>

      <SwapRow>
        <Button
          fullWidth
          onClick={onSwap}
          aria-pressed={swapped}
          title={
            swapped
              ? 'Put the topographic map back in the sidebar and the 3D viewport in the centre'
              : 'Put the 3D viewport in the sidebar and the topographic map in the centre'
          }
        >
          Swap views
        </Button>
      </SwapRow>

      <ScenePanel title="Scene">
        <Info>
          <dt>File</dt>
          <dd title={info.fileName ?? 'compiled-in default scene'}>
            {info.fileName ?? 'default scene'}
            {info.dirty ? ' *' : ''}
          </dd>
          <dt>Grid</dt>
          <dd data-testid="scene-grid">
            {info.width} × {info.height} samples
          </dd>
          <dt>Spacing</dt>
          <dd data-testid="scene-spacing">
            {info.spacingX} × {info.spacingY} m
          </dd>
          <dt>Elevation</dt>
          <dd data-testid="scene-elevation">{elevation}</dd>
          <dt>Camera</dt>
          <dd data-testid="scene-camera">
            {Math.round(info.cameraX)}, {Math.round(info.cameraY)}, {Math.round(info.cameraZ)} m ·
            hdg {Math.trunc(info.heading)}° pitch {Math.trunc(info.pitch)}°
          </dd>
          <dt>Source</dt>
          <dd>{info.source === 'imported' ? 'imported file' : 'generated (fractal)'}</dd>
        </Info>
        <ToolbarRow>
          <Button primary fullWidth onClick={onRender} disabled={renderDisabled}>
            Render
          </Button>
        </ToolbarRow>
      </ScenePanel>
    </Stack>
  );
}
