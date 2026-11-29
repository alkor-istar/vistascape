// @vitest-environment node
/**
 * C3: the elevation range the renderer keeps in its globals (stored min and
 * stored max). Only the post-scan rescan writes them, and the `.V4S` loader does
 * not call it for a file with a settings block — so a scene loaded
 * in the GUI is coloured against the *previous* landscape's range until an
 * edit, a generate, a sea level or a vertical scale rescans (coloring.md
 * rule 1). Before C3 VistaScape only modelled the script-start pair (1/240); the
 * GUI path now carries the stored pair in `V4sImport.loaderRange` and the
 * kernel colour pass reads it through `ColorParams.stored_range`.
 */
import { describe, expect, it } from 'vitest';

import { applyLoadRange, currentElevationRange, storedElevationRange } from '@/scene/colorInputs';
import { colorParams } from '@/scene/colorMaps';
import { createDefaultDocument, type SceneDocument, type V4sImport } from '@/scene/document';

/** A landscape imported from a `.V4S` with a settings block. */
function loadedDocument(loaderRange: [number, number] = [1, 240]): SceneDocument {
  const document = createDefaultDocument();
  document.terrain = {
    source: {
      kind: 'imported',
      blobId: 'grid',
      width: 560,
      height: 560,
      minElevation: 111,
      maxElevation: 2502,
    },
    edits: [],
  };
  // Only the range matters here; the rest of the import record is opaque
  // `.V4S` round-trip state (`scene/v4s.ts`).
  document.importV4s = { loaderRange } as V4sImport;
  return document;
}

const RANGE: readonly [number, number] = [1, 240];

describe('the stored elevation range (C3)', () => {
  it('is what the loader left for a scene with a settings block', () => {
    expect(storedElevationRange(loadedDocument())).toEqual(RANGE);
    // A generated landscape was scanned: its own range applies.
    expect(storedElevationRange(createDefaultDocument())).toBeNull();
    // No import record at all (a native document, a fresh scene).
    const bare = loadedDocument();
    bare.importV4s = null;
    expect(storedElevationRange(bare)).toBeNull();
  });

  it('is carried to the kernel with the colouring parameters', () => {
    expect(colorParams(loadedDocument()).stored_range).toEqual(RANGE);
    // Generate (or a new document): the kernel computes the real range.
    expect(colorParams(createDefaultDocument()).stored_range).toBeNull();
  });

  it('stops applying after a generate, an edit, a sea level or a vertical scale', () => {
    const generated = loadedDocument();
    generated.terrain.source = {
      kind: 'generated',
      seed: 7,
      size: 'small',
      roughness: 100,
      featureSize: 4,
      island: true,
    };
    expect(storedElevationRange(generated)).toBeNull();
    expect(colorParams(generated).stored_range).toBeNull();

    const edited = loadedDocument();
    edited.terrain.edits = [{ kind: 'smooth' }];
    expect(storedElevationRange(edited)).toBeNull();

    const sea = loadedDocument();
    sea.settings.sea_level = 1200;
    expect(storedElevationRange(sea)).toBeNull();

    // The destructive vertical scale is followed by a rescan (dispatcher
    // case 0x405), so the globals hold the scaled grid's range.
    const scaled = loadedDocument();
    scaled.settings.vertical_scale = 1.5;
    expect(storedElevationRange(scaled)).toBeNull();
    expect(colorParams(scaled).stored_range).toBeNull();
  });

  it('is what the next load inherits', () => {
    // Session start: the flat placeholder's scan.
    expect(currentElevationRange(createDefaultDocument(), null)).toEqual(RANGE);

    // A generated landscape was scanned, so it wins over the placeholder.
    const generated = createDefaultDocument();
    const live: readonly [number, number] = [111, 2502];
    expect(currentElevationRange(generated, live)).toEqual([111, 2502]);

    // A loaded scene is *not* rescanned: loading a second one still sees the
    // range the session started with, not the first scene's own range.
    expect(currentElevationRange(loadedDocument(), live)).toEqual(RANGE);

    // …but after the session edits the loaded grid, the live range is the
    // rescan and the next load inherits it.
    const edited = loadedDocument();
    edited.terrain.edits = [{ kind: 'smooth' }];
    expect(currentElevationRange(edited, live)).toEqual([111, 2502]);

    // A destructive vertical scale is rescanned too: the globals are the
    // scaled range (the scan's truncation, and the sign of k, are the only
    // effects the skip of 0 / -0x8000 can have on a range).
    const scaled = createDefaultDocument();
    scaled.settings.vertical_scale = 2;
    expect(currentElevationRange(scaled, live)).toEqual([222, 5004]);
    scaled.settings.vertical_scale = -2;
    expect(currentElevationRange(scaled, live)).toEqual([-5004, -222]);
    scaled.settings.vertical_scale = 0;
    expect(currentElevationRange(scaled, live)).toEqual([0, 0]);
  });

  it('is written onto a document whose load keeps the previous range', () => {
    // A `.V4S` with a settings block: the decoded document asks for a range.
    const next = loadedDocument([0, 0]);
    applyLoadRange(next, createDefaultDocument(), null);
    expect(next.importV4s?.loaderRange).toEqual(RANGE);

    // A file whose load rescans (startup.v4s: no settings block) has no
    // `loaderRange`, so the helper leaves it alone.
    const rescanned = createDefaultDocument();
    applyLoadRange(rescanned, loadedDocument(), [111, 2502]);
    expect(rescanned.importV4s).toBeNull();
  });
});
