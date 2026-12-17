import styled from 'styled-components';

import { Panel } from '@/app/ui';
import { TopoMapView } from '@/screens/topo';

const MapPanel = styled(Panel)`
  flex: 1 1 auto;
  min-height: 160px;
`;

/**
 * The topographic map panel. It lives in the left column by default and can be
 * swapped into the centre workspace with the 3D viewport (`LeftColumn`'s
 * swap button in its toolbar).
 *
 * The map is the real one (docs/user-guide.md): hypsometric terrain
 * with a hillshade, the camera/target/view-cone markers, zoom, pan, the cursor
 * readout and click placement. The Topo screen hosts the same component at
 * workspace size.
 */
export interface TopoMapProps {
  onSwap?: () => void;
  swapped?: boolean;
}

export function TopoMap({ onSwap, swapped }: TopoMapProps = {}) {
  return (
    <MapPanel title="Topographic map" scroll={false} data-panel-focus="topo" tabIndex={-1}>
      <TopoMapView onSwap={onSwap} swapped={swapped} />
    </MapPanel>
  );
}
