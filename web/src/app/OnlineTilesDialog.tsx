/**
 * File ▸ Import ▸ Online Elevation Tiles…: which part of the Earth to fetch.
 *
 * The user pastes a latitude/longitude and picks a grid size and spacing; the
 * dialog previews the area, the zoom level the tiles come from and how many
 * tiles will be downloaded. The fetch itself is `io/onlineTiles.ts`.
 */
import { useMemo, useState } from 'react';

import { useFeatureSettings } from '@/app/featureSettings';
import { Button, Dialog, Field, NumberField, SelectField, TextField } from '@/app/ui';
import {
  DEFAULT_TILE_TEMPLATE,
  MAX_ONLINE_SPACING,
  MIN_ONLINE_SPACING,
  ONLINE_SIZES,
  TERRAIN_TILES_ATTRIBUTION,
  parseCoordinates,
  planArea,
  requestProblem,
  type OnlineAreaRequest,
} from '@/io/onlineTiles';
import { formatLatLon } from '@/scene/geo';

/** The largest size, like the OhMyGod landscape tier, is experimental. */
const EXPERIMENTAL_SIZE = 4097;

export interface OnlineTilesDialogProps {
  open: boolean;
  /** The configured template, shown so the user sees where requests go. */
  template: string;
  /** The open landscape's samples per side, used as the initial size when it is one of the tiers. */
  currentSamples?: number;
  onCancel: () => void;
  onAccept: (request: OnlineAreaRequest) => void;
}

function formatKm(metres: number): string {
  return metres >= 10000 ? `${(metres / 1000).toFixed(0)} km` : `${(metres / 1000).toFixed(1)} km`;
}

export function OnlineTilesDialog({
  open,
  template,
  currentSamples,
  onCancel,
  onAccept,
}: OnlineTilesDialogProps) {
  const { experimental } = useFeatureSettings();
  const sizes = ONLINE_SIZES.filter((size) => experimental || size !== EXPERIMENTAL_SIZE);
  const [coordinates, setCoordinates] = useState('46.5577, 7.9814');
  const [samples, setSamples] = useState<number>(513);
  // Each time the dialog opens, start from the open landscape's size when it
  // is one of the tiers (a fixed-size landscape rejects a larger grid).
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (
      open &&
      currentSamples !== undefined &&
      (sizes as readonly number[]).includes(currentSamples)
    ) {
      setSamples(currentSamples);
    }
  }
  const [spacing, setSpacing] = useState(30);

  const point = parseCoordinates(coordinates);
  const request: OnlineAreaRequest | null = point ? { ...point, samples, spacing } : null;
  const problem = request
    ? requestProblem(request)
    : 'Enter a latitude and longitude, e.g. 46.5577, 7.9814 or 46.5577N 7.9814E.';
  const plan = useMemo(
    () => (request && !requestProblem(request) ? planArea(request) : null),
    // The request is rebuilt every render; its fields are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [request?.lat, request?.lon, request?.samples, request?.spacing],
  );
  const isDefault = template.trim() === DEFAULT_TILE_TEMPLATE;

  return (
    <Dialog
      open={open}
      title="Online Elevation Tiles"
      onClose={onCancel}
      width={460}
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button
            primary
            disabled={problem !== null || request === null}
            onClick={() => request && onAccept(request)}
          >
            Download
          </Button>
        </>
      }
    >
      <div data-testid="online-tiles-dialog">
        <p style={{ margin: '0 0 8px', fontSize: 12, lineHeight: 1.5 }}>
          Builds a landscape centred on a point of the Earth from Terrarium elevation tiles.
        </p>
        <Field label="Latitude, longitude" htmlFor="online-coordinates" inline>
          <TextField
            id="online-coordinates"
            ariaLabel="Latitude, longitude"
            value={coordinates}
            onChange={setCoordinates}
            placeholder="46.5577, 7.9814"
            width={200}
          />
        </Field>
        <Field label="Size" htmlFor="online-size" inline>
          <SelectField
            ariaLabel="Size"
            value={samples}
            options={sizes.map((size) => ({ label: `${size} × ${size}`, value: size }))}
            onChange={setSamples}
            width={200}
          />
        </Field>
        <Field label="Spacing" htmlFor="online-spacing" inline>
          <NumberField
            id="online-spacing"
            value={spacing}
            onChange={setSpacing}
            min={MIN_ONLINE_SPACING}
            max={MAX_ONLINE_SPACING}
            step={5}
            precision={1}
            unit="m"
          />
        </Field>
        <div aria-live="polite" style={{ fontSize: 12, lineHeight: 1.5, margin: '8px 0' }}>
          {problem ? (
            <p role="alert" style={{ margin: 0 }}>
              {problem}
            </p>
          ) : plan && point ? (
            <>
              <div data-testid="online-tiles-summary">
                {formatLatLon(point.lat, point.lon)} · {formatKm(plan.extentMetres)} ×{' '}
                {formatKm(plan.extentMetres)} · zoom {plan.zoom} ({plan.sourceMetres.toFixed(1)} m
                pixels) · {plan.tiles.length} {plan.tiles.length === 1 ? 'tile' : 'tiles'}
              </div>
              {plan.warnings.map((warning) => (
                <div key={warning}>Note: {warning}.</div>
              ))}
              {spacing < 25 ? (
                <div>
                  Outside a few countries the source data is about 30 m (SRTM), so a finer spacing
                  is smoother rather than more detailed.
                </div>
              ) : null}
            </>
          ) : null}
        </div>
        <p style={{ margin: 0, fontSize: 11, lineHeight: 1.5 }}>
          Tiles come from <code style={{ wordBreak: 'break-all' }}>{template}</code> (File ▸
          Settings). The server learns which tiles you ask for.
          {isDefault ? ` ${TERRAIN_TILES_ATTRIBUTION}` : ''}
        </p>
      </div>
    </Dialog>
  );
}
