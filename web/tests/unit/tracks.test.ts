// @vitest-environment node
/**
 * Keyframe tracks (usability plan U8): the pure evaluator, the document
 * migration, the store edits, the presets and the cost estimate.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { clearTrackOverride, getTrackOverride, setTrackFrame } from '@/render/trackOverride';
import { createDefaultDocument, migrateAnimation, migrateDocument } from '@/scene/document';
import type { AnimationTrack, SceneDocument, TrackKey } from '@/scene/document';
import { createSceneStore } from '@/scene/store';
import { SETTING_ROWS } from '@/scene/schema.gen';
import * as edits from '@/scene/trackEdits';
import { presetTracks, timeLapseLocation } from '@/scene/trackPresets';
import {
  animateClassOf,
  animatableSettingIds,
  applyEase,
  clampTrackValue,
  estimateTrackCost,
  evaluateTracks,
  hasActiveTracks,
  interpolateKeys,
  kernelSettings,
  trackCost,
  withTrackValues,
} from '@/scene/tracks';

const k = (
  frame: number,
  value: number | number[],
  ease: TrackKey['ease'] = 'linear',
): TrackKey => ({
  frame,
  value,
  ease,
});

function track(
  id: string,
  target: AnimationTrack['target'],
  keys: TrackKey[],
  enabled = true,
): AnimationTrack {
  return { id, target, keys, enabled };
}

function withTracks(...tracks: AnimationTrack[]): SceneDocument {
  const document = createDefaultDocument();
  document.animation = { tracks };
  return document;
}

describe('catalogue animate classes', () => {
  it('marks the intended classes and leaves terrain and camera out', () => {
    expect(animateClassOf('haze')).toBe('uniform');
    expect(animateClassOf('sun_azimuth')).toBe('shade');
    expect(animateClassOf('snow_line')).toBe('colour');
    expect(animateClassOf('tree_density')).toBe('trees');
    expect(animateClassOf('grid_size')).toBeNull();
    expect(animateClassOf('random_seed')).toBeNull();
    expect(animateClassOf('camera_position')).toBeNull();
    expect(animatableSettingIds().length).toBeGreaterThan(20);
    for (const id of animatableSettingIds()) expect(SETTING_ROWS[id].kind).toBe('setting');
  });

  it('needs a component index for vector settings', () => {
    expect(trackCost({ kind: 'setting', id: 'bloom' })).toBeNull();
    expect(trackCost({ kind: 'setting', id: 'bloom', index: 1 })).toBe('uniform');
    expect(trackCost({ kind: 'setting', id: 'bloom', index: 3 })).toBeNull();
    expect(trackCost({ kind: 'setting', id: 'nonsense' })).toBeNull();
    expect(trackCost({ kind: 'colour', slot: 3, channel: 'rgb' })).toBe('slot');
  });
});

describe('interpolation', () => {
  it('holds the end values and interpolates linearly', () => {
    const keys = [k(10, 0), k(20, 100)];
    expect(interpolateKeys(keys, 0)).toBe(0);
    expect(interpolateKeys(keys, 10)).toBe(0);
    expect(interpolateKeys(keys, 15)).toBe(50);
    expect(interpolateKeys(keys, 99)).toBe(100);
    expect(interpolateKeys([], 3)).toBeNull();
  });

  it('applies the previous key ease: smooth and step', () => {
    expect(applyEase('smooth', 0.5)).toBe(0.5);
    expect(applyEase('smooth', 0.25)).toBeLessThan(0.25);
    expect(interpolateKeys([k(0, 0, 'smooth'), k(10, 100)], 2.5)).toBeCloseTo(15.625, 5);
    const step = [k(0, 1, 'step'), k(10, 9)];
    expect(interpolateKeys(step, 9)).toBe(1);
    expect(interpolateKeys(step, 10)).toBe(9);
  });

  it('sorts unsorted keys', () => {
    expect(interpolateKeys([k(20, 100), k(10, 0)], 15)).toBe(50);
  });

  it('interpolates RGB through OKLab and keeps the end colours exact', () => {
    const keys = [k(0, [255, 0, 0]), k(10, [0, 0, 255])];
    expect(interpolateKeys(keys, 0)).toEqual([255, 0, 0]);
    expect(interpolateKeys(keys, 10)).toEqual([0, 0, 255]);
    const mid = interpolateKeys(keys, 5) as number[];
    // A straight sRGB mix would be [128, 0, 128]; OKLab keeps the lightness up.
    expect(mid).not.toEqual([128, 0, 128]);
    expect(mid.every((channel) => Number.isInteger(channel))).toBe(true);
  });
});

describe('clamping', () => {
  it('clamps to the setting ranges and rounds whole-number settings', () => {
    expect(clampTrackValue({ kind: 'setting', id: 'exposure' }, 400)).toBe(255);
    expect(clampTrackValue({ kind: 'setting', id: 'exposure' }, -3)).toBe(0);
    expect(clampTrackValue({ kind: 'setting', id: 'haze' }, 10.6)).toBe(11);
    expect(clampTrackValue({ kind: 'setting', id: 'exposure_ev' }, 9.5)).toBe(6);
    expect(clampTrackValue({ kind: 'setting', id: 'bloom', index: 0 }, 3)).toBe(1);
    expect(clampTrackValue({ kind: 'colour', slot: 1, channel: 'rgb' }, 300)).toBe(255);
    expect(clampTrackValue({ kind: 'setting', id: 'haze' }, Number.NaN)).toBe(0);
  });
});

describe('evaluateTracks', () => {
  it('writes setting values, vector components and colour slots', () => {
    const document = withTracks(
      track('haze', { kind: 'setting', id: 'haze' }, [k(0, 0), k(10, 100)]),
      track('bloom1', { kind: 'setting', id: 'bloom', index: 1 }, [k(0, 1), k(10, 3)]),
      track('rgb', { kind: 'colour', slot: 0x21, channel: 'rgb' }, [
        k(0, [10, 20, 30]),
        k(10, [200, 100, 50]),
      ]),
      track('rough', { kind: 'colour', slot: 0x21, channel: 'roughness' }, [k(0, 0), k(10, 300)]),
    );
    const overlay = evaluateTracks(document, 5);
    expect(overlay.settings.haze).toBe(50);
    expect(overlay.settings.bloom).toEqual([
      document.settings.bloom[0],
      2,
      document.settings.bloom[2],
    ]);
    expect(overlay.colours[0x21]?.rgb).toHaveLength(3);
    expect(overlay.colours[0x21]?.attributes?.roughness).toBe(150);
    expect([...overlay.classes].sort()).toEqual(['slot', 'uniform']);
    // Frame 10 clamps the attribute byte.
    expect(evaluateTracks(document, 10).colours[0x21]?.attributes?.roughness).toBe(255);
  });

  it('skips disabled, empty and non-animatable tracks, and is empty without tracks', () => {
    const document = withTracks(
      track('off', { kind: 'setting', id: 'haze' }, [k(0, 5)], false),
      track('empty', { kind: 'setting', id: 'exposure' }, []),
      track('seed', { kind: 'setting', id: 'random_seed' }, [k(0, 5)]),
    );
    expect(evaluateTracks(document, 3).settings).toEqual({});
    expect(hasActiveTracks(document)).toBe(false);
    expect(hasActiveTracks(createDefaultDocument())).toBe(false);
    expect(
      hasActiveTracks(withTracks(track('on', { kind: 'setting', id: 'haze' }, [k(0, 5)]))),
    ).toBe(true);
  });

  it('applies the overlay to a copy and a keyed sun switches sun-from-time off', () => {
    const document = withTracks(
      track('az', { kind: 'setting', id: 'sun_azimuth' }, [k(0, -90), k(10, 90)]),
    );
    document.settings.sun_from_time = 1;
    const frame = withTrackValues(document, 5);
    expect(frame.settings.sun_azimuth).toBe(0);
    expect(frame.settings.sun_from_time).toBe(0);
    expect(document.settings.sun_from_time).toBe(1);
    expect(frame.colours).toBe(document.colours);
    expect(withTrackValues(createDefaultDocument(), 5).settings.haze).toBe(
      createDefaultDocument().settings.haze,
    );
  });

  it('separates the kernel-class settings', () => {
    const document = withTracks(
      track('snow', { kind: 'setting', id: 'snow_line' }, [k(0, 100), k(10, 200)]),
      track('haze', { kind: 'setting', id: 'haze' }, [k(0, 1), k(10, 2)]),
    );
    const overlay = evaluateTracks(document, 5);
    expect(kernelSettings(document, overlay)).toEqual({ snow_line: 150 });
  });
});

describe('migration and the store', () => {
  it('drops malformed tracks and keys, sorts, de-duplicates and carries unknown keys', () => {
    const migrated = migrateAnimation({
      future: 1,
      tracks: [
        {
          id: 'a',
          target: { kind: 'setting', id: 'haze' },
          keys: [
            { frame: 5, value: 2, ease: 'smooth' },
            { frame: 1, value: 1, ease: 'weird' },
            { frame: 5, value: 3, ease: 'step' },
            { frame: -1, value: 9 },
            { frame: 2, value: 'x' },
          ],
        },
        { id: 'a', target: { kind: 'setting', id: 'haze' }, keys: [] },
        { id: 'b', target: { kind: 'bogus' }, keys: [] },
        { id: 'c', target: { kind: 'colour', slot: 999, channel: 'rgb' }, keys: [] },
        { id: 'd', target: { kind: 'colour', slot: 3, channel: 'rgb' }, keys: [k(0, [1, 2])] },
        'junk',
      ],
    });
    expect(migrated?.future).toBe(1);
    expect(migrated?.tracks.map((entry) => entry.id)).toEqual(['a', 'd']);
    expect(migrated?.tracks[0]?.keys).toEqual([
      { frame: 1, value: 1, ease: 'linear' },
      { frame: 5, value: 3, ease: 'step' },
    ]);
    expect(migrated?.tracks[1]?.keys).toEqual([]);
    expect(migrateAnimation([1])).toBeUndefined();
  });

  it('migrateDocument keeps a valid block and drops a wrong-shaped one', () => {
    const good = withTracks(track('t', { kind: 'setting', id: 'haze' }, [k(0, 1)]));
    expect(migrateDocument(JSON.parse(JSON.stringify(good))).animation).toEqual(good.animation);
    expect('animation' in migrateDocument({ ...createDefaultDocument(), animation: 3 })).toBe(
      false,
    );
  });
});

describe('track edits', () => {
  afterEach(() => undefined);

  function storeDocument() {
    const store = createSceneStore();
    return store;
  }

  it('adds a key from the current value and rejects a non-animatable target', () => {
    const store = storeDocument();
    store.getState().update((draft) => {
      expect(edits.addKeyToDraft(draft, { kind: 'setting', id: 'haze' }, 12)).toBe(true);
      expect(edits.addKeyToDraft(draft, { kind: 'setting', id: 'random_seed' }, 3)).toBe(false);
      expect(edits.addKeyToDraft(draft, { kind: 'setting', id: 'bloom' }, 3)).toBe(false);
      expect(edits.addKeyToDraft(draft, { kind: 'colour', slot: 0x21, channel: 'rgb' }, 4)).toBe(
        true,
      );
      expect(
        edits.addKeyToDraft(draft, { kind: 'colour', slot: 0x21, channel: 'rgb' }, 4, [1, 2, 3]),
      ).toBe(true);
    });
    const animation = store.getState().document.animation!;
    expect(animation.tracks.map((entry) => entry.id)).toEqual(['haze', 'slot33.rgb']);
    expect(animation.tracks[0]!.keys).toEqual([
      { frame: 12, value: store.getState().document.settings.haze, ease: 'linear' },
    ]);
    // One key per frame: the second colour key replaced the first.
    expect(animation.tracks[1]!.keys).toEqual([{ frame: 4, value: [1, 2, 3], ease: 'linear' }]);
  });

  it('bumps only the animation area and one undo step restores it', () => {
    const store = storeDocument();
    const before = { ...store.getState().revisions };
    store.getState().update((draft) => {
      edits.addKeyToDraft(draft, { kind: 'setting', id: 'haze' }, 0, 10);
    });
    const after = store.getState().revisions;
    expect(after.animation).toBe(before.animation + 1);
    expect(after.settings).toBe(before.settings);
    expect(after.terrain).toBe(before.terrain);
    store.getState().undo();
    expect(store.getState().document.animation).toBeUndefined();
  });

  it('moves a key keeping order and replacing a key at the target frame', () => {
    const store = storeDocument();
    store.getState().update((draft) => {
      edits.addKeyToDraft(draft, { kind: 'setting', id: 'haze' }, 0, 1);
      edits.addKeyToDraft(draft, { kind: 'setting', id: 'haze' }, 10, 2);
      edits.addKeyToDraft(draft, { kind: 'setting', id: 'haze' }, 20, 3);
    });
    store.getState().update((draft) => {
      expect(edits.moveKeyInDraft(draft, 'haze', 0, 15)).toBe(1);
      expect(edits.moveKeyInDraft(draft, 'haze', 2, 10)).toBe(0 + 0);
    });
    const frames = store.getState().document.animation!.tracks[0]!.keys.map((key) => key.frame);
    expect(frames).toEqual([10, 15]);
  });

  it('trackIdFor avoids collisions and labels read well', () => {
    expect(edits.trackIdFor({ kind: 'setting', id: 'haze' }, new Set(['haze']))).toBe('haze-2');
    expect(edits.targetLabel({ kind: 'setting', id: 'bloom', index: 1 })).toBe('bloom [1]');
    expect(edits.targetLabel({ kind: 'colour', slot: 4, channel: 'roughness' })).toBe(
      'Colour 4 roughness',
    );
  });
});

describe('presets', () => {
  it('time-lapse builds a sun arc from the geo location with an unwrapped azimuth', () => {
    const document = createDefaultDocument();
    document.geo = {
      lat: 46.5,
      lon: 7.5,
      crs: 'EPSG:4326',
      cellMetres: [30, 30],
      northUp: true,
      source: 'test',
    };
    document.settings.utc_offset_h = 2;
    expect(timeLapseLocation(document)).toMatchObject({ latitude: 46.5, source: 'geo' });
    const tracks = presetTracks('time-lapse', document, 100);
    expect(tracks.map((entry) => (entry.target as { id: string }).id)).toEqual([
      'sun_azimuth',
      'sun_declination',
    ]);
    const azimuth = tracks[0]!.keys.map((key) => key.value as number);
    // The scene azimuth runs counter-clockwise, so the day is monotonically falling.
    for (let index = 1; index < azimuth.length; index += 1) {
      expect(azimuth[index]!).toBeLessThan(azimuth[index - 1]! + 1e-6);
    }
    expect(tracks[0]!.keys[0]!.frame).toBe(0);
    expect(tracks[0]!.keys.at(-1)!.frame).toBe(99);
    const declination = tracks[1]!.keys.map((key) => key.value as number);
    expect(Math.max(...declination)).toBeGreaterThan(50);
    expect(Math.min(...declination)).toBe(0);
  });

  it('falls back to the settings location and returns nothing in polar night', () => {
    const document = createDefaultDocument();
    expect(timeLapseLocation(document).source).toBe('settings');
    document.settings.sun_datetime = [2026, 12, 21, 12, 0];
    document.settings.geo_location = [89, 0];
    expect(presetTracks('time-lapse', document, 50)).toEqual([]);
  });

  it('weather and seasons build valid, animatable tracks over the frame range', () => {
    const document = createDefaultDocument();
    for (const id of ['weather', 'seasons'] as const) {
      const tracks = presetTracks(id, document, 60);
      expect(tracks.length).toBeGreaterThan(1);
      for (const entry of tracks) {
        expect(trackCost(entry.target)).not.toBeNull();
        expect(entry.keys.at(-1)!.frame).toBe(59);
        expect(entry.keys[0]!.frame).toBe(0);
      }
    }
    const seasons = presetTracks('seasons', document, 60);
    expect(seasons.some((entry) => entry.target.kind === 'colour')).toBe(true);
  });

  it('applies a preset as one undo step', () => {
    const store = createSceneStore();
    const before = store.getState().revision;
    store.getState().update((draft) => {
      for (const entry of presetTracks('weather', draft, 40)) {
        const target = edits.ensureTrack(draft, entry.target);
        if (target) target.keys = entry.keys;
      }
    });
    expect(store.getState().revision).toBe(before + 1);
    expect(store.getState().document.animation!.tracks).toHaveLength(2);
    store.getState().undo();
    expect(store.getState().document.animation).toBeUndefined();
  });
});

describe('cost estimate', () => {
  it('is zero for free tracks and scales with kernel classes, frames and grid size', () => {
    const free = withTracks(track('h', { kind: 'setting', id: 'haze' }, [k(0, 1)]));
    expect(estimateTrackCost(free, 100, 4e6)).toEqual({
      classes: [],
      kernelFrames: 0,
      extraSeconds: 0,
    });
    const kernel = withTracks(
      track('s', { kind: 'setting', id: 'snow_line' }, [k(0, 1)]),
      track('a', { kind: 'setting', id: 'sun_azimuth' }, [k(0, 1)]),
      track('o', { kind: 'setting', id: 'snow_line' }, [k(0, 1)], false),
    );
    const small = estimateTrackCost(kernel, 100, 1e6);
    expect(small.classes).toEqual(['shade', 'colour']);
    expect(small.extraSeconds).toBeGreaterThan(0);
    expect(estimateTrackCost(kernel, 200, 1e6).extraSeconds).toBeCloseTo(small.extraSeconds * 2, 6);
    expect(estimateTrackCost(kernel, 100, 4e6).extraSeconds).toBeCloseTo(small.extraSeconds * 4, 6);
  });
});

describe('track override', () => {
  const owner = {};
  afterEach(() => clearTrackOverride(owner));

  it('installs an overlay for the owner only and clears it', () => {
    const document = withTracks(track('h', { kind: 'setting', id: 'haze' }, [k(0, 0), k(10, 10)]));
    const overlay = setTrackFrame(document, 5, owner);
    expect(overlay?.settings.haze).toBe(5);
    expect(getTrackOverride()).toBe(overlay);
    clearTrackOverride({});
    expect(getTrackOverride()).toBe(overlay);
    expect(setTrackFrame(createDefaultDocument(), 5, owner)).toBeNull();
    expect(getTrackOverride()).toBeNull();
  });
});
