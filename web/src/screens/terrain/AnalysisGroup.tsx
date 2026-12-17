import { Field, SelectField, Stack } from '@/app/ui';
import { AUX_CHANNELS, type AnalysisView } from '@/render/terrainAux';
import { setAnalysisView, useAnalysisView, useTerrainAnalysis } from '@/scene/terrainAnalysis';

import { Note } from '../shared';
import { Progress, ProgressFill } from './RefineGroup';

const OPTIONS: readonly { label: string; value: AnalysisView }[] = [
  { label: 'Off', value: 'off' },
  ...AUX_CHANNELS.map((channel) => ({ label: channel.label, value: channel.id })),
];

/**
 * Manipulation ▸ Analysis view (Enhanced only): drapes one terrain-analysis
 * channel (`render/terrainAux.ts`) over the preview in false colour, so the
 * flow, wetness, curvature, deposition and slope maps can be inspected. A
 * view preference, not scene data: it is not saved and not undoable, and a
 * final render ignores it.
 */
export function AnalysisGroup() {
  const view = useAnalysisView();
  const analysis = useTerrainAnalysis();
  const deposition = view === 'deposition' && analysis.maps ? analysis.maps.deposition : null;
  return (
    <Stack gap={4} data-testid="analysis-group">
      <Field
        label="Analysis view"
        help="Show a terrain-analysis map on the preview: flow (upslope catchment), wetness index, curvature (blue concave, red convex), ambient occlusion (with Terrain AO on), deposition and slope. Computed from the final landscape; the preview only."
      >
        <SelectField
          value={view}
          options={OPTIONS}
          ariaLabel="Analysis view"
          onChange={setAnalysisView}
        />
      </Field>
      {analysis.status === 'running' && analysis.progress !== null ? (
        <Progress
          role="progressbar"
          aria-label="Terrain analysis"
          aria-valuenow={Math.round(analysis.progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <ProgressFill $value={analysis.progress} />
        </Progress>
      ) : null}
      {analysis.status === 'error' ? <Note>Analysis failed: {analysis.error}</Note> : null}
      {deposition === 'proxy' ? (
        <Note>
          No hydraulic erosion describes this landscape: deposition is estimated from curvature and
          flow.
        </Note>
      ) : null}
    </Stack>
  );
}
