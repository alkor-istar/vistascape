/**
 * Look presets (usability plan U7): the bundled looks are valid, applying one
 * is a single undo step that skips locked slots, the override document equals
 * the committed one, `.vslook` files round-trip, and `document.looks`
 * survives the native format.
 */
import { describe, expect, it } from 'vitest';

import { editorFor } from '@/app/paramEditor';
import { createDefaultDocument, migrateDocument, migrateLooks } from '@/scene/document';
import { documentFromNative, documentToNative } from '@/scene/native';
import {
  applyLook,
  applyLookToDraft,
  BUILTIN_LOOKS,
  captureLook,
  documentWithLook,
  LOOK_SETTING_IDS,
  lookChanges,
  parseVsLook,
  serializeVsLook,
  uniqueLookId,
  VSLOOK_FORMAT,
  type LookPreset,
} from '@/scene/lookPresets';
import { PALETTE_PARAMETERS } from '@/scene/schema.palette.gen';
import { SCENE_DEFAULTS } from '@/scene/schema.gen';
import { createSceneStore } from '@/scene/store';
import { MemoryBlobStore } from '@/io/blobStore';

const paletteById = new Map(PALETTE_PARAMETERS.map((row) => [row.id, row]));

describe('bundled looks', () => {
  it('ships the six curated looks', () => {
    expect(BUILTIN_LOOKS.map((look) => look.id)).toEqual([
      'golden-hour',
      'overcast',
      'winter',
      'desert',
      'clear-noon',
      'night',
    ]);
  });

  it.each(BUILTIN_LOOKS.map((look) => [look.id, look] as const))(
    '%s uses real look settings with in-range values',
    (_id, look) => {
      // The sanitiser drops unknown ids and wrong shapes, so nothing may be lost.
      const raw = JSON.parse(JSON.stringify(look)) as LookPreset;
      expect(Object.keys(look.settings).length).toBeGreaterThan(0);
      for (const [id, value] of Object.entries(raw.settings)) {
        expect(LOOK_SETTING_IDS as readonly string[]).toContain(id);
        expect(Object.hasOwn(SCENE_DEFAULTS, id)).toBe(true);
        expect(typeof value).toBe(
          typeof (SCENE_DEFAULTS as unknown as Record<string, unknown>)[id],
        );
        const row = paletteById.get(id);
        const editor = row
          ? editorFor({
              range: row.range,
              unit: row.unit,
              defaultValue: SCENE_DEFAULTS[id as 'haze'],
            })
          : null;
        if (editor?.kind === 'number' && typeof value === 'number') {
          // Sliders of 0..255 are not clamped by the renderer, but a bundled look stays inside.
          if (editor.min !== undefined) expect(value).toBeGreaterThanOrEqual(editor.min);
          if (editor.max !== undefined) expect(value).toBeLessThanOrEqual(editor.max);
        }
        if (editor?.kind === 'toggle') expect([0, 1]).toContain(value);
      }
      for (const [slot, change] of Object.entries(look.colours ?? {})) {
        expect(Number.isInteger(Number(slot)) && Number(slot) >= 0 && Number(slot) < 256).toBe(
          true,
        );
        for (const channel of change.rgb ?? []) {
          expect(channel).toBeGreaterThanOrEqual(0);
          expect(channel).toBeLessThanOrEqual(255);
        }
      }
    },
  );
});

describe('applying a look', () => {
  it('is one undo step and Ctrl+Z restores every field', () => {
    const store = createSceneStore();
    const before = structuredClone(store.getState().document);
    const night = BUILTIN_LOOKS.find((look) => look.id === 'night')!;
    applyLook(night, store);
    const state = store.getState();
    expect(state.past).toHaveLength(1);
    expect(state.document.settings.sun_declination).toBe(2);
    expect(state.document.colours.slots[33]!.rgb).toEqual([6, 10, 32]);
    expect(state.document.looks?.active).toBe('night');
    state.undo();
    expect(store.getState().document).toEqual(before);
  });

  it('bumps the settings, colours and editor areas but not terrain', () => {
    const store = createSceneStore();
    const start = { ...store.getState().revisions };
    applyLook(BUILTIN_LOOKS[0]!, store);
    const next = store.getState().revisions;
    expect(next.settings).toBeGreaterThan(start.settings);
    expect(next.colours).toBeGreaterThan(start.colours);
    expect(next.editor).toBeGreaterThan(start.editor);
    expect(next.terrain).toBe(start.terrain);
  });

  it('skips locked slots', () => {
    const store = createSceneStore();
    store.getState().update((draft) => {
      draft.materials = { locked: [33] };
    });
    const sky = structuredClone(store.getState().document.colours.slots[33]!);
    const horizon = store.getState().document.colours.slots[32]!.rgb;
    applyLook(
      BUILTIN_LOOKS.find((look) => look.id === 'night')!,
      store,
    );
    const slots = store.getState().document.colours.slots;
    expect(slots[33]).toEqual(sky);
    expect(slots[32]!.rgb).not.toEqual(horizon);
    expect(slots[32]!.rgb).toEqual([18, 26, 56]);
  });

  it('a manual sun clears "sun from time" unless the look sets it', () => {
    const document = createDefaultDocument();
    document.settings.sun_from_time = 1;
    const look: LookPreset = { id: 'x', label: 'x', settings: { sun_declination: 30 } };
    expect(documentWithLook(document, look).settings.sun_from_time).toBe(0);
    const keep: LookPreset = {
      id: 'y',
      label: 'y',
      settings: { sun_declination: 30, sun_from_time: 1 },
    };
    expect(documentWithLook(document, keep).settings.sun_from_time).toBe(1);
  });

  it('the override document equals the committed one', () => {
    for (const look of BUILTIN_LOOKS) {
      const document = createDefaultDocument();
      document.materials = { locked: [25] };
      const preview = documentWithLook(document, look);
      const committed = structuredClone(document);
      applyLookToDraft(committed, look);
      expect(preview.settings).toEqual(committed.settings);
      expect(preview.colours).toEqual(committed.colours);
      // The preview never touches the document it was made from.
      expect(document.settings).toEqual(createDefaultDocument().settings);
    }
  });

  it('lists what a look changes', () => {
    const document = createDefaultDocument();
    const changes = lookChanges(
      document,
      BUILTIN_LOOKS.find((look) => look.id === 'overcast')!,
    );
    expect(changes.map((change) => change.id)).toContain('shadows');
    expect(changes.find((change) => change.id === 'shadows')).toMatchObject({
      before: 1,
      after: 0,
    });
  });

  it('captures the scene as a look that applies back to the same scene', () => {
    const document = createDefaultDocument();
    document.settings.haze = 777;
    document.colours.slots[33]!.rgb = [1, 2, 3];
    const look = captureLook(document, 'mine', 'Mine');
    const other = createDefaultDocument();
    applyLookToDraft(other, look);
    expect(other.settings.haze).toBe(777);
    expect(other.colours.slots[33]!.rgb).toEqual([1, 2, 3]);
    // Locked slots are left out of a capture.
    expect(captureLook(document, 'm', 'M', new Set([33])).colours?.['33']).toBeUndefined();
  });
});

describe('.vslook files', () => {
  it('round-trips looks', () => {
    const text = serializeVsLook(BUILTIN_LOOKS);
    expect(JSON.parse(text).format).toBe(VSLOOK_FORMAT);
    expect(parseVsLook(text)).toEqual(BUILTIN_LOOKS);
  });

  it('drops unknown settings and malformed slots, keeps the rest', () => {
    const text = JSON.stringify({
      format: VSLOOK_FORMAT,
      looks: [
        {
          id: 'a',
          label: 'A',
          settings: { haze: 5, not_a_setting: 1, sun_declination: 'x', bloom: [0.1, 1, 2] },
          colours: { '33': { rgb: [1, 2, 3] }, '999': { rgb: [1, 2, 3] }, '5': { rgb: [1, 2] } },
        },
        { label: 'no id' },
      ],
    });
    const [look] = parseVsLook(text);
    expect(look!.settings).toEqual({ haze: 5, bloom: [0.1, 1, 2] });
    expect(Object.keys(look!.colours ?? {})).toEqual(['33']);
  });

  it('rejects other files with a readable message', () => {
    expect(() => parseVsLook('not json')).toThrow(/not a look file/);
    expect(() => parseVsLook('{"format":"other"}')).toThrow(/not a VistaScape look file/);
    expect(() => parseVsLook(JSON.stringify({ format: VSLOOK_FORMAT, looks: [] }))).toThrow(
      /no usable looks/,
    );
  });

  it('makes unique ids', () => {
    const taken = new Set(['user-dusk']);
    expect(uniqueLookId('Dusk', taken)).toBe('user-dusk-2');
    expect(uniqueLookId('!!', new Set())).toBe('user-look');
  });
});

describe('document.looks', () => {
  it('keeps well-formed presets and unknown keys, drops bad ones', () => {
    const migrated = migrateLooks({
      active: 7,
      overrides: { haze: 1 },
      presets: [
        { id: 'a', label: 'A', settings: { haze: 3 } },
        { nope: true },
        { id: 'a', label: 'dup', settings: {} },
      ],
    });
    expect(migrated).toEqual({
      overrides: { haze: 1 },
      presets: [{ id: 'a', label: 'A', settings: { haze: 3 } }],
    });
    expect(migrateLooks([1])).toBeUndefined();
  });

  it('survives the .vscape round trip', async () => {
    const document = createDefaultDocument();
    document.looks = { active: 'night', presets: [BUILTIN_LOOKS[5]!] };
    const archive = await documentToNative(document, new MemoryBlobStore());
    const back = await documentFromNative(archive, new MemoryBlobStore());
    expect(back.looks).toEqual(document.looks);
    expect(migrateDocument(JSON.parse(JSON.stringify(document))).looks).toEqual(document.looks);
  });
});
