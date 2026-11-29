/**
 * The Topo screen (docs/user-guide.md): the topographic map at
 * workspace size plus the controls the renderer puts around it — the zoom
 * buttons live on the map itself, this screen adds the two placement modes and
 * the render bounding box.
 *
 * The map is also a persistent panel (`app/layout/TopoMap.tsx`); both hosts
 * render the same component, so the two views never disagree.
 */
import styled from 'styled-components';

import { Field, Panel, Stack } from '@/app/ui';
import { useUiStore } from '@/scene/uiState';

import { BoundingBoxFields, MapButton, TopoMapView } from './topo';

const MapPanel = styled(Panel)`
  flex: 1 1 auto;
  min-height: 200px;
`;

const ControlsPanel = styled(Panel)`
  flex: none;
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
`;

export function TopoScreen() {
  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);

  return (
    <Stack gap={8} grow>
      <MapPanel title="Topographic map" scroll={false}>
        <TopoMapView />
      </MapPanel>

      <ControlsPanel title="Map">
        <Field
          label="Place on the map"
          help="Arm a mode, then click the map. The mode stays armed until you press it again."
        >
          <Row>
            <MapButton
              type="button"
              aria-pressed={placement === 'camera'}
              $active={placement === 'camera'}
              onClick={() => togglePlacement('camera')}
            >
              Place camera
            </MapButton>
            <MapButton
              type="button"
              aria-pressed={placement === 'target'}
              $active={placement === 'target'}
              onClick={() => togglePlacement('target')}
            >
              Place target
            </MapButton>
          </Row>
        </Field>

        <BoundingBoxFields />
      </ControlsPanel>
    </Stack>
  );
}
