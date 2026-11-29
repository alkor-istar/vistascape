/**
 * File ▸ Import ▸ Elevations ▸ Binary Elevation Data… — the renderer's raw
 * int16 importer dialog, on VistaScape's dialog wrapper.
 *
 * The renderer asked for the file, the width, the height and a header-skip
 * byte count (defaults: the current grid and 0), and read little-endian int16
 * samples row-major into the top-left of the grid. A raw file
 * carries no header, spacing or unit, so VistaScape also asks for the **byte
 * order** (little is the renderer's order, big is offered for files written on
 * a big-endian machine) and the **cell spacing** (default 30 m, the loader
 * default), and reports the exact byte count the dimensions imply.
 *
 * Script runs never see this dialog: `LoadBinaryDEM <file> <width> <height>
 * [spacing]` fails instead (docs/formats/dem.md).
 */
import { useState } from 'react';
import { Button } from 'react95';
import styled from 'styled-components';

import { Dialog, Field, NumberField, SelectField } from '@/app/ui';
import {
  binaryElevationByteLength,
  type BinaryByteOrder,
  type BinaryElevationOptions,
  type BinaryElevationRequest,
  type BinaryLayoutGuess,
} from '@/io/heightImport';
import { MAX_REGION_SAMPLES } from '@/io/region';

const Text = styled.p`
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
`;

const Fields = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin-bottom: 8px;
`;

const Status = styled.p<{ $bad: boolean }>`
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  font-weight: ${({ $bad }) => ($bad ? 700 : 400)};
  color: ${({ theme, $bad }) => ($bad ? theme.anchor : theme.app.textMuted)};
`;

const BYTE_ORDERS = [
  { label: 'Little-endian (the renderer)', value: 'little' as const },
  { label: 'Big-endian', value: 'big' as const },
];

const INFERRED_TEXT: Record<BinaryLayoutGuess['inferred'], string> = {
  name: 'The width and height are taken from the file name; check them.',
  size: 'The file is a square raster, so its width and height are filled in from its size.',
  grid: 'The file size does not settle the dimensions, so the current grid is filled in.',
};

/** The dialog's editable state. */
export interface BinaryLayoutDraft {
  width: number;
  height: number;
  headerSkip: number;
  cellSize: number;
  byteOrder: BinaryByteOrder;
}

/**
 * Why the draft cannot be imported, or null. Pure so the rule is unit-tested:
 * the samples must fit exactly (`headerSkip + width · height · 2` bytes).
 */
export function binaryLayoutProblem(draft: BinaryLayoutDraft, byteLength: number): string | null {
  const side = (value: number, label: string): string | null =>
    Number.isInteger(value) && value >= 2 && value <= MAX_REGION_SAMPLES
      ? null
      : `The ${label} must be a whole number from 2 to ${MAX_REGION_SAMPLES} samples.`;
  const problem =
    side(draft.width, 'width') ??
    side(draft.height, 'height') ??
    (Number.isInteger(draft.headerSkip) && draft.headerSkip >= 0
      ? null
      : 'The header skip must be 0 bytes or more.') ??
    (Number.isFinite(draft.cellSize) && draft.cellSize > 0
      ? null
      : 'The cell spacing must be a positive number of metres.');
  if (problem) return problem;
  const expected = binaryElevationByteLength(draft.width, draft.height, draft.headerSkip);
  if (expected !== byteLength) {
    return (
      `${byteLength.toLocaleString()} bytes ≠ ${draft.width} × ${draft.height} int16 samples` +
      `${draft.headerSkip ? ` after a ${draft.headerSkip}-byte header` : ''} ` +
      `(${expected.toLocaleString()} bytes). Check the width, height` +
      `${draft.headerSkip ? ' and header skip' : ''}.`
    );
  }
  return null;
}

export interface BinaryElevationDialogProps {
  request: BinaryElevationRequest | null;
  onCancel: () => void;
  onAccept: (options: BinaryElevationOptions) => void;
}

/** Wrapper that reseeds the form whenever a new file opens it. */
export function BinaryElevationDialog({ request, onCancel, onAccept }: BinaryElevationDialogProps) {
  if (!request) return null;
  return (
    <BinaryElevationForm
      key={`${request.fileName}:${request.byteLength}`}
      request={request}
      onCancel={onCancel}
      onAccept={onAccept}
    />
  );
}

function BinaryElevationForm({
  request,
  onCancel,
  onAccept,
}: {
  request: BinaryElevationRequest;
  onCancel: () => void;
  onAccept: (options: BinaryElevationOptions) => void;
}) {
  const guess = request.guess;
  const [draft, setDraft] = useState<BinaryLayoutDraft>({
    width: guess.width,
    height: guess.height,
    headerSkip: guess.headerSkip,
    cellSize: guess.cellSize,
    byteOrder: guess.byteOrder,
  });
  const update = (patch: Partial<BinaryLayoutDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const problem = binaryLayoutProblem(draft, request.byteLength);
  const accept = () => {
    if (problem) return;
    onAccept({
      width: draft.width,
      height: draft.height,
      byteOrder: draft.byteOrder,
      headerSkip: draft.headerSkip,
      cellSize: draft.cellSize,
    });
  };

  return (
    <Dialog
      open
      title="Binary Elevation Data"
      onClose={onCancel}
      width={420}
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button primary disabled={problem !== null} onClick={accept}>
            Import
          </Button>
        </>
      }
    >
      <Text>
        {request.fileName} is {request.byteLength.toLocaleString()} bytes of raw 16-bit integers.
        Its first sample is the landscape&apos;s <strong>south-west</strong> corner (row 0 is the
        southern row, the renderer&apos;s order); values are taken as metres.
      </Text>
      <Fields>
        <Field label="Width" htmlFor="binary-width" inline>
          <NumberField
            id="binary-width"
            value={draft.width}
            onChange={(width) => update({ width })}
            min={2}
            max={MAX_REGION_SAMPLES}
            step={1}
            precision={0}
            unit="samples"
          />
        </Field>
        <Field label="Height" htmlFor="binary-height" inline>
          <NumberField
            id="binary-height"
            value={draft.height}
            onChange={(height) => update({ height })}
            min={2}
            max={MAX_REGION_SAMPLES}
            step={1}
            precision={0}
            unit="rows"
          />
        </Field>
        <Field
          label="Header skip"
          help="Bytes before the first sample (the renderer's dialog field); usually 0."
          htmlFor="binary-skip"
          inline
        >
          <NumberField
            id="binary-skip"
            value={draft.headerSkip}
            onChange={(headerSkip) => update({ headerSkip })}
            min={0}
            step={1}
            precision={0}
            unit="bytes"
          />
        </Field>
        <Field
          label="Cell spacing"
          help="Metres between samples. Raw files carry none; 30 m is the loader default."
          htmlFor="binary-spacing"
          inline
        >
          <NumberField
            id="binary-spacing"
            value={draft.cellSize}
            onChange={(cellSize) => update({ cellSize })}
            min={0.001}
            step={1}
            precision={3}
            unit="m"
          />
        </Field>
        <Field label="Byte order">
          <SelectField
            value={draft.byteOrder}
            options={BYTE_ORDERS}
            onChange={(byteOrder) => update({ byteOrder })}
            ariaLabel="Byte order"
          />
        </Field>
      </Fields>
      <Text>{INFERRED_TEXT[guess.inferred]}</Text>
      <Status $bad={problem !== null} role={problem ? 'alert' : undefined}>
        {problem ??
          `Ready: ${draft.width} × ${draft.height} samples, ${draft.cellSize} m cells, ` +
            `${(draft.width - 1) * (draft.height - 1)} landscape cells.`}
      </Status>
    </Dialog>
  );
}
