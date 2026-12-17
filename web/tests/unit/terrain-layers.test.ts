// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, migrateDocument } from '@/scene/document';
import {
  DEFAULT_VALLEY,
  activeEdits,
  activeIndexOf,
  effectiveGridSpacing,
  spacingFor,
  terrainStateKey,
  type GeneratedSource,
  type TerrainEdit,
  type TerrainEntry,
} from '@/scene/terrain';
import {
  canMove,
  canRemoveRow,
  editClass,
  layerRows,
  moveRow,
  paramValue,
  removeRow,
  rowDisabled,
  rowLabel,
  setRowDisabled,
  setRowLabel,
  stretchPosition,
  tunableParams,
  withParam,
  type EditClass,
  type LayerLog,
} from '@/scene/terrainLayers';
import { editVerticalScale } from '@/scene/verticalScale';

const source: GeneratedSource = {
  kind: 'generated',
  seed: 1,
  size: 'small',
  roughness: 100,
  featureSize: 1,
  island: false,
};

const smooth: TerrainEntry = { kind: 'smooth' };
const erode: TerrainEntry = { kind: 'erode', iterations: 3 };
const enlarge: TerrainEntry = { kind: 'enlargeAll', interpolate: true };
const brush = (col: number): TerrainEntry => ({ kind: 'brush', brush: 'raise', col, row: 1 });
const log = (edits: TerrainEntry[], stretchAt: number | null = null): LayerLog => ({
  edits,
  stretchAt,
});
const kinds = (value: LayerLog): string[] => value.edits.map((entry) => entry.kind);

describe('activeEdits', () => {
  it('returns a log without metadata as is', () => {
    const edits = [smooth, erode];
    expect(activeEdits(edits)).toBe(edits);
  });

  it('drops disabled entries and strips the metadata', () => {
    const edits: TerrainEntry[] = [
      { ...smooth, id: 'a', label: 'Soft' },
      { ...erode, id: 'b', disabled: true },
      { kind: 'verticalScale', factor: 2, id: 'c' },
    ];
    const active = activeEdits(edits);
    expect(active).toEqual([{ kind: 'smooth' }, { kind: 'verticalScale', factor: 2 }]);
    expect(Object.keys(active[0]!)).toEqual(['kind']);
    // Memoised per input array.
    expect(activeEdits(edits)).toBe(active);
  });

  it('maps a full-log position into active index space', () => {
    const edits: TerrainEntry[] = [smooth, { ...erode, disabled: true }, smooth];
    expect(activeIndexOf(edits, 0)).toBe(0);
    expect(activeIndexOf(edits, 2)).toBe(1);
    expect(activeIndexOf(edits, 3)).toBe(2);
    expect(activeIndexOf(edits, 99)).toBe(2);
  });
});

describe('cache keys ignore layer metadata', () => {
  it('is stable under labels, ids and a disabled-then-enabled round trip', () => {
    const plain = terrainStateKey(source, [smooth, erode], 5);
    expect(terrainStateKey(source, [{ ...smooth, id: 'x', label: 'Soft' }, erode], 5)).toBe(plain);
    const off = setRowDisabled([smooth, erode], { start: 0, end: 1 }, true);
    expect(terrainStateKey(source, off, 5)).toBe(terrainStateKey(source, [erode], 5));
    const on = setRowDisabled(off, { start: 0, end: 1 }, false);
    expect(terrainStateKey(source, on, 5)).toBe(plain);
  });

  it('drops the seed from the key when the only seeded entry is disabled', () => {
    const edits = setRowDisabled([erode, smooth], { start: 0, end: 1 }, true);
    expect(terrainStateKey(source, edits, 5)).toBe(terrainStateKey(source, edits, 6));
  });
});

describe('derived values read the active log', () => {
  it('ignores a disabled enlarge in the spacing', () => {
    const edits: TerrainEntry[] = [{ ...enlarge, disabled: true }, smooth];
    expect(spacingFor(30, edits)).toBe(30);
    const document = createDefaultDocument();
    document.terrain.edits = edits;
    const base = effectiveGridSpacing(createDefaultDocument());
    expect(effectiveGridSpacing(document)).toEqual(base);
    document.terrain.edits = [enlarge];
    expect(effectiveGridSpacing(document)[0]).toBe(base[0] / 2);
  });

  it('ignores a disabled vertical scale', () => {
    const document = createDefaultDocument();
    document.terrain.edits = [
      { kind: 'verticalScale', factor: 2, disabled: true },
      { kind: 'verticalScale', factor: 3 },
    ];
    expect(editVerticalScale(document)).toBe(3);
  });
});

describe('edit classes', () => {
  it('classifies every kind (a new kind must pick a class here)', () => {
    const table: Record<TerrainEdit['kind'], EditClass> = {
      fractalize: 'global',
      stretch: 'addressed',
      smooth: 'global',
      erode: 'global',
      enlargeAll: 'barrier',
      enlargeSection: 'barrier',
      shrink: 'barrier',
      brush: 'addressed',
      smudge: 'addressed',
      verticalScale: 'global',
      offset: 'global',
      refine: 'barrier',
      thermalErosion: 'addressed',
      hydraulicErosion: 'addressed',
      carve: 'addressed',
      water: 'addressed',
    };
    const samples: TerrainEdit[] = [
      { kind: 'fractalize', roughness: 1, divisor: 1 },
      { kind: 'stretch', divisor: 1, valley: DEFAULT_VALLEY },
      smooth,
      erode,
      enlarge,
      { kind: 'enlargeSection', x: 0, y: 0, interpolate: false },
      { kind: 'shrink', autoSize: true },
      brush(1),
      { kind: 'smudge', cells: [] },
      { kind: 'verticalScale', factor: 1 },
      { kind: 'offset', metres: -10 },
      {
        kind: 'refine',
        factor: 2,
        smoothness: 0.5,
        peakSharpness: 0.5,
        detail: 0,
        decay: 0,
        steep: 0,
        ridged: 0,
        spacing: 30,
      },
      { kind: 'thermalErosion', iterations: 1, talusDeg: 30, rate: 0.5, spacing: 30 },
      {
        kind: 'hydraulicErosion',
        droplets: 1,
        inertia: 0.1,
        capacity: 4,
        strength: 0.3,
        deposition: 0.3,
        evaporation: 0.01,
        radius: 3,
        spacing: 30,
      },
      { kind: 'carve', cells: [] },
      { kind: 'water', cells: [] },
    ];
    expect(new Set(samples.map((edit) => edit.kind))).toEqual(new Set(Object.keys(table)));
    for (const edit of samples) expect(editClass(edit)).toBe(table[edit.kind]);
  });
});

describe('rows', () => {
  it('groups consecutive brush strokes and a carve + water pair', () => {
    const edits: TerrainEntry[] = [
      smooth,
      brush(1),
      brush(2),
      brush(3),
      { kind: 'carve', cells: [1, 1, 5] },
      { kind: 'water', cells: [1, 1] },
      erode,
    ];
    const value = log(edits);
    const rows = layerRows(value);
    expect(rows.map((row) => [row.start, row.end])).toEqual([
      [0, 1],
      [1, 4],
      [4, 6],
      [6, 7],
    ]);
    expect(rowLabel(value, rows[1]!)).toBe('Brush ×3');
    expect(rowLabel(value, rows[2]!)).toBe('Water tool (1 cells)');
  });

  it('does not pair a lone carve with an empty water marker', () => {
    const value = log([
      { kind: 'carve', cells: [1, 1, 5] },
      { kind: 'water', cells: [] },
    ]);
    expect(layerRows(value)).toHaveLength(2);
  });

  it('places the stretch marker at its gap and splits a group there', () => {
    const value = log([brush(1), brush(2), smooth], 1);
    const rows = layerRows(value);
    expect(rows.map((row) => row.type)).toEqual(['edit', 'stretch', 'edit', 'edit']);
    expect(layerRows(log([smooth], 0))[0]!.type).toBe('stretch');
    expect(layerRows(log([smooth], 1))[1]!.type).toBe('stretch');
  });

  it('toggles a group as a unit and names it on its first entry', () => {
    const edits = [brush(1), brush(2), smooth];
    const off = setRowDisabled(edits, { start: 0, end: 2 }, true);
    expect(off.map((entry) => entry.disabled)).toEqual([true, true, undefined]);
    const value = log(off);
    expect(rowDisabled(value, layerRows(value)[0]!)).toBe(true);
    expect(rowDisabled(value, layerRows(value)[1]!)).toBe(false);
    const named = setRowLabel(edits, { start: 0, end: 2 }, '  Hill ');
    expect(named[0]!.label).toBe('Hill');
    expect(named[1]!.label).toBeUndefined();
    expect(setRowLabel(named, { start: 0, end: 2 }, ' ')[0]!.label).toBeUndefined();
  });

  it('normalises the stretch position', () => {
    expect(stretchPosition(undefined, 3)).toBeNull();
    expect(stretchPosition({}, 3)).toBe(3);
    expect(stretchPosition({ afterEdit: 9 }, 3)).toBe(3);
    expect(stretchPosition({ afterEdit: 1 }, 3)).toBe(1);
  });
});

describe('reorder rules', () => {
  it('lets global edits move anywhere, even across a barrier', () => {
    const value = log([smooth, enlarge, brush(1)]);
    expect(canMove(value, 0, 2)).toBeNull();
    expect(kinds(moveRow(value, 0, 2)!)).toEqual(['enlargeAll', 'brush', 'smooth']);
  });

  it('keeps cell-addressed edits on their side of a barrier', () => {
    const value = log([brush(1), enlarge, brush(2), smooth]);
    expect(canMove(value, 0, 1)).toMatch(/cannot cross a resizing edit/);
    expect(canMove(value, 2, 0)).toMatch(/cannot cross a resizing edit/);
    expect(moveRow(value, 0, 1)).toBeNull();
    // Within one regime a cell-addressed edit can pass a global one.
    expect(canMove(value, 2, 3)).toBeNull();
  });

  it('keeps barriers in order and off cell-addressed edits', () => {
    const value = log([enlarge, { kind: 'shrink', autoSize: false }, brush(1)]);
    expect(canMove(value, 0, 1)).toMatch(/keep their order/);
    expect(canMove(value, 1, 2)).toMatch(/grid size/);
    // A barrier can move over global edits only.
    const free = log([enlarge, smooth, erode]);
    expect(canMove(free, 0, 2)).toBeNull();
  });

  it('refuses a no-op, an out-of-range target and the stretch marker', () => {
    const value = log([smooth, erode], 1);
    expect(canMove(value, 0, 0)).not.toBeNull();
    expect(canMove(value, 0, 9)).not.toBeNull();
    expect(canMove(value, 1, 0)).toMatch(/Stretch controls/);
  });

  it('keeps the stretch at its gap while entries move across it', () => {
    // [smooth] stretch [erode]: moving erode below the stretch warps it too.
    const value = log([smooth, erode], 1);
    const moved = moveRow(value, 2, 0)!;
    expect(kinds(moved)).toEqual(['erode', 'smooth']);
    expect(moved.stretchAt).toBe(2);
    const back = moveRow(moved, 1, 2)!;
    expect(kinds(back)).toEqual(['erode', 'smooth']);
    expect(back.stretchAt).toBe(1);
  });

  it('moves a whole brush group', () => {
    const value = log([brush(1), brush(2), smooth]);
    const moved = moveRow(value, 0, 1)!;
    expect(kinds(moved)).toEqual(['smooth', 'brush', 'brush']);
  });
});

describe('barrier safety', () => {
  it('blocks removing a resizing edit while cell-addressed edits sit above it', () => {
    const value = log([enlarge, brush(1)]);
    expect(canRemoveRow(value, 0)).toMatch(/Later edits/);
    expect(removeRow(value, 0)).toBeNull();
    expect(canRemoveRow(value, 1)).toBeNull();
    // Disabled cell edits still count: their coordinates belong to the grid.
    const disabled = log(setRowDisabled(value.edits, { start: 1, end: 2 }, true));
    expect(canRemoveRow(disabled, 0)).not.toBeNull();
    // Global edits above do not matter.
    expect(canRemoveRow(log([enlarge, smooth]), 0)).toBeNull();
  });

  it('keeps the stretch gap when an entry is deleted', () => {
    const value = log([smooth, erode, smooth], 2);
    const removed = removeRow(value, 0)!;
    expect(kinds(removed)).toEqual(['erode', 'smooth']);
    expect(removed.stretchAt).toBe(1);
    const after = removeRow(value, 3)!;
    expect(after.stretchAt).toBe(2);
  });
});

describe('re-tune', () => {
  it('lists parameters for the parametric kinds only', () => {
    expect(tunableParams(brush(1))).toEqual([]);
    expect(tunableParams({ kind: 'smudge', cells: [] })).toEqual([]);
    expect(tunableParams(erode).map((param) => param.key)).toEqual(['iterations']);
    expect(
      tunableParams({ kind: 'fractalize', roughness: 1, divisor: 2 }).map((p) => p.key),
    ).toEqual(['roughness', 'divisor']);
  });

  it('sets a parameter, keeping the metadata and the other fields', () => {
    const entry: TerrainEntry = { kind: 'erode', iterations: 3, id: 'e1', label: 'Wear' };
    expect(withParam(entry, 'iterations', 7.9)).toEqual({ ...entry, iterations: 7 });
    expect(withParam(entry, 'iterations', 0)).toEqual({ ...entry, iterations: 1 });
    expect(withParam(entry, 'iterations', Number.NaN)).toBeNull();
    expect(withParam(entry, 'nope', 1)).toBeNull();
  });

  it('accepts only feature sizes for a divisor and edits the stretch valley', () => {
    const fractal: TerrainEntry = { kind: 'fractalize', roughness: 100, divisor: 2 };
    expect(withParam(fractal, 'divisor', 4)).toEqual({ ...fractal, divisor: 4 });
    expect(withParam(fractal, 'divisor', 3)).toBeNull();
    const stretch: TerrainEntry = { kind: 'stretch', divisor: 2, valley: { ...DEFAULT_VALLEY } };
    const tuned = withParam(stretch, 'valley.width', 250)!;
    expect(tuned.kind === 'stretch' && tuned.valley).toEqual({ ...DEFAULT_VALLEY, width: 250 });
    expect(paramValue(tuned, 'valley.width')).toBe(250);
  });
});

describe('document migration', () => {
  it('keeps well-formed layer metadata and drops malformed fields', () => {
    const raw = JSON.parse(JSON.stringify(createDefaultDocument())) as Record<string, unknown>;
    (raw.terrain as { edits: unknown[] }).edits = [
      { kind: 'smooth', id: 'a', label: 'Soft', disabled: true },
      { kind: 'erode', iterations: 2, id: 7, label: '', disabled: false },
    ];
    const document = migrateDocument(raw);
    expect(document.terrain.edits).toEqual([
      { kind: 'smooth', id: 'a', label: 'Soft', disabled: true },
      { kind: 'erode', iterations: 2 },
    ]);
  });
});
