import { FilePlus, Redo2, Search, Undo2 } from 'lucide-react';
import { Toolbar } from 'react95';
import styled from 'styled-components';
import { useShallow } from 'zustand/react/shallow';

import { TopoMap } from '@/app/layout/TopoMap';
import { ViewportSlot } from '@/app/layout/ViewportHost';
import { Button, Panel, Stack } from '@/app/ui';
import { selectSceneInfo, useSceneStore } from '@/scene/store';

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

const ActionToolbar = styled(Toolbar)`
  gap: 4px;
  flex: none;
`;

const Spring = styled.span`
  flex: 1 1 0;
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
  onNewScene: () => void;
  onSearch: () => void;
}

/**
 * Left column: topographic map (or, when swapped, a slot for the single 3D
 * viewport) over the scene summary, with the Render button below. `grow` lets the same element fill the narrow-layout drawer.
 */
export function LeftColumn({
  onRender,
  renderDisabled = false,
  swapped,
  onSwap,
  onNewScene,
  onSearch,
}: LeftColumnProps) {
  const info = useSceneStore(useShallow(selectSceneInfo));
  const canUndo = useSceneStore((state) => state.past.length > 0);
  const canRedo = useSceneStore((state) => state.future.length > 0);
  const elevation =
    info.minElevation !== null && info.maxElevation !== null
      ? `${info.minElevation} … ${info.maxElevation} m`
      : '—';

  return (
    <Stack gap={6} grow>
      {/* Holds whichever view currently lives in the sidebar (topo map or the
          viewport slot; the viewport itself is rendered once by the shell). */}
      <Stack grow fill gap={0}>
        {swapped ? <ViewportSlot /> : <TopoMap onSwap={onSwap} swapped={swapped} />}
      </Stack>

      <ActionToolbar aria-label="Quick actions">
        <Button square title="New scene" aria-label="New scene" onClick={onNewScene}>
          <FilePlus size={16} aria-hidden />
        </Button>
        <Button
          square
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          disabled={!canUndo}
          onClick={() => useSceneStore.getState().undo()}
        >
          <Undo2 size={16} aria-hidden />
        </Button>
        <Button
          square
          title="Redo (Ctrl+Shift+Z)"
          aria-label="Redo"
          disabled={!canRedo}
          onClick={() => useSceneStore.getState().redo()}
        >
          <Redo2 size={16} aria-hidden />
        </Button>
        <Spring />
        <Button
          square
          title="Search settings, commands and screens (Ctrl+K)"
          aria-label="Search"
          onClick={onSearch}
        >
          <Search size={16} aria-hidden />
        </Button>
      </ActionToolbar>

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
