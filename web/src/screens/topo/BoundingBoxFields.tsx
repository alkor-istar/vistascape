/**
 * The render bounding box (docs/user-guide.md, parameters.md `bbox`):
 * shared by the Topo screen and the Camera screen, which is where it is
 * reachable from the tabs.
 */
import styled from 'styled-components';

import { Field, NumberField, Stack, Toggle } from '@/app/ui';
import { useSceneStore } from '@/scene/store';
import { useTerrainRuntime } from '@/scene/terrainRuntime';

const BboxGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
`;

/** `settings.bbox` is `[on, x0, y0, x1, y1]` in grid cells (parameters.md). */
const BBOX_INDEX = { x0: 1, y0: 2, x1: 3, y1: 4 } as const;

type BboxField = keyof typeof BBOX_INDEX;

export function BoundingBoxFields() {
  const grid = useTerrainRuntime().grid;
  const bbox = useSceneStore((state) => state.document.settings.bbox);
  const update = useSceneStore((state) => state.update);

  const maxX = grid?.width ?? 0;
  const maxY = grid?.height ?? 0;

  const setField = (field: BboxField) => (value: number) => {
    update((document) => {
      // Clamped to the grid; the drawn box sorts the corners, so the fields can
      // be typed in either order (the renderer sorts its two map clicks).
      document.settings.bbox[BBOX_INDEX[field]] = Math.min(
        field === 'x0' || field === 'x1' ? maxX : maxY,
        Math.max(0, Math.round(value)),
      );
    });
  };

  return (
    <Field
      label="Bounding box"
      help="Render only the area inside the box. Coordinates are grid cells, origin at the south-west corner."
    >
      <Stack gap={6}>
        <Toggle
          label="Limit the render to the box"
          checked={bbox[0] !== 0}
          disabled={!grid}
          onChange={(checked) =>
            update((document) => {
              document.settings.bbox[0] = checked ? 1 : 0;
            })
          }
        />
        <BboxGrid>
          <NumberField
            value={bbox[1]}
            onChange={setField('x0')}
            min={0}
            max={maxX}
            step={1}
            unit="cell"
            disabled={!grid}
            ariaLabel="Bounding box west"
          />
          <NumberField
            value={bbox[2]}
            onChange={setField('y0')}
            min={0}
            max={maxY}
            step={1}
            unit="cell"
            disabled={!grid}
            ariaLabel="Bounding box south"
          />
          <NumberField
            value={bbox[3]}
            onChange={setField('x1')}
            min={0}
            max={maxX}
            step={1}
            unit="cell"
            disabled={!grid}
            ariaLabel="Bounding box east"
          />
          <NumberField
            value={bbox[4]}
            onChange={setField('y1')}
            min={0}
            max={maxY}
            step={1}
            unit="cell"
            disabled={!grid}
            ariaLabel="Bounding box north"
          />
        </BboxGrid>
      </Stack>
    </Field>
  );
}
