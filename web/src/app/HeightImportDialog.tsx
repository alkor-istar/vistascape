/**
 * The import summary step for a georeferenced height raster (File ▸ Import ▸
 * GeoTIFF / SRTM / Terrarium, File ▸ Open Region… and the online tile fetch).
 *
 * It shows what is about to become the landscape: where it is on Earth, its
 * extent, cell size, vertical range and the grid it resamples to, and lets the
 * user cancel before the open scene is replaced. Rasters without a location
 * import directly, exactly as before.
 */
import styled from 'styled-components';

import { Button, Dialog } from '@/app/ui';
import type { HeightSummary } from '@/io/heightImport';

const Table = styled.dl`
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 2px 12px;
  margin: 0 0 8px;
  font-size: 12px;

  dt {
    color: ${({ theme }) => theme.app.textMuted};
  }

  dd {
    margin: 0;
    font-variant-numeric: tabular-nums;
  }
`;

const Warnings = styled.ul`
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.5;
`;

/** `12.3 km` or `850 m`. */
export function formatExtent(metres: number): string {
  return metres >= 10000 ? `${(metres / 1000).toFixed(1)} km` : `${Math.round(metres)} m`;
}

export interface HeightImportDialogProps {
  summary: HeightSummary | null;
  onCancel: () => void;
  onAccept: () => void;
}

export function HeightImportDialog({ summary, onCancel, onAccept }: HeightImportDialogProps) {
  if (!summary) return null;
  const cell =
    Math.abs(summary.cellX - summary.cellY) < 1e-6 * summary.cellX
      ? `${summary.cellX.toFixed(2)} m`
      : `${summary.cellX.toFixed(2)} × ${summary.cellY.toFixed(2)} m`;
  return (
    <Dialog
      open
      title="Import elevation data"
      onClose={onCancel}
      width={440}
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button primary onClick={onAccept}>
            Import
          </Button>
        </>
      }
    >
      <div data-testid="height-import-summary">
        <Table>
          <dt>File</dt>
          <dd>{summary.fileName}</dd>
          <dt>Format</dt>
          <dd>{summary.format}</dd>
          <dt>Location</dt>
          <dd>{summary.location ? `${summary.location} (centre)` : 'unknown'}</dd>
          <dt>Coordinate system</dt>
          <dd>{summary.crs ?? '—'}</dd>
          <dt>Extent</dt>
          <dd>
            {formatExtent(summary.extentX)} × {formatExtent(summary.extentY)}
          </dd>
          <dt>Samples</dt>
          <dd>
            {summary.samplesX} × {summary.samplesY}, {cell} apart
          </dd>
          <dt>Elevation</dt>
          <dd>
            {summary.min} … {summary.max} m
          </dd>
          <dt>Landscape grid</dt>
          <dd>
            {summary.cellsX} × {summary.cellsY} cells
          </dd>
        </Table>
        {summary.warnings.length > 0 ? (
          <Warnings>
            {summary.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </Warnings>
        ) : null}
      </div>
    </Dialog>
  );
}
