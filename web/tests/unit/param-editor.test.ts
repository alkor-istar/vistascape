// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { editorFor, toggleValue } from '@/app/paramEditor';
import { PALETTE_PARAMETERS } from '@/scene/schema.palette.gen';
import { SCENE_DEFAULTS } from '@/scene/schema.gen';

const edit = (range: string | null, defaultValue: unknown, unit: string | null = null) =>
  editorFor({ range, unit, defaultValue });

describe('editorFor', () => {
  it('makes a toggle from 0/1', () => {
    expect(edit('0/1', 0)).toEqual({ kind: 'toggle' });
    expect(toggleValue(true)).toBe(1);
    expect(toggleValue(false)).toBe(0);
  });

  it('makes a select from a slash list or labelled values', () => {
    expect(edit('1 / 2 / 4 / 8', 1)).toEqual({
      kind: 'select',
      options: [1, 2, 4, 8].map((value) => ({ value, label: String(value) })),
    });
    expect(edit('0 = slot sky, 1 = physical', 0)).toEqual({
      kind: 'select',
      options: [
        { value: 0, label: 'slot sky' },
        { value: 1, label: 'physical' },
      ],
    });
    expect(edit('−1 / 0 / 1 / 2', 0)).toMatchObject({ kind: 'select' });
  });

  it('reads min and max from a range', () => {
    expect(edit('0–100 (clamped)', 50, '%')).toEqual({
      kind: 'number',
      min: 0,
      max: 100,
      step: 1,
      unit: '%',
    });
    expect(edit('slider 0–255; field and script any int', 80)).toMatchObject({ min: 0, max: 255 });
    expect(edit('0.05…10', 1)).toMatchObject({ min: 0.05, max: 10, step: 0.01 });
  });

  it('falls back to an unbounded number, with fractions for floats', () => {
    expect(edit('int, not clamped', 3)).toEqual({ kind: 'number', step: 1 });
    expect(edit('any float', 0)).toMatchObject({ step: 0.01 });
    expect(edit(null, 2.5)).toMatchObject({ step: 0.01 });
  });

  it('does not edit lists or strings inline', () => {
    expect(edit('any float', [1, 2, 3])).toBeNull();
    expect(edit(null, 'name')).toBeNull();
  });

  it('gives every scalar setting a sane editor', () => {
    let editable = 0;
    for (const row of PALETTE_PARAMETERS) {
      const value = (SCENE_DEFAULTS as unknown as Record<string, unknown>)[row.id];
      const editor = editorFor({ range: row.range, unit: row.unit, defaultValue: value });
      if (typeof value !== 'number') {
        expect(editor, row.id).toBeNull();
        continue;
      }
      editable += 1;
      expect(editor, row.id).not.toBeNull();
      if (editor?.kind === 'select') expect(editor.options.length).toBeGreaterThanOrEqual(2);
      if (editor?.kind === 'number' && editor.min !== undefined && editor.max !== undefined) {
        expect(editor.min, row.id).toBeLessThan(editor.max);
      }
    }
    expect(editable).toBeGreaterThan(50);
  });
});
