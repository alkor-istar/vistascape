// @vitest-environment node
/**
 * W2 — the `.V4S` export carries the live wave phase
 * (`docs/architecture.md` rule 5, `docs/formats/v4s.md` § Web port).
 *
 * A final render advances the live phase (`phi += 2π/speed`) but never writes the
 * document: a render is not an undoable edit. The renderer's saver copies its
 * post-advance percent global, so the export
 * substitutes the live percent in a copy — the store, its history and the
 * preview are untouched, and a scene with no advance exports the same bytes.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { containerBytesFromDocument, parseContainer } from '@/scene/v4s';
import {
  advanceWavePhase,
  resetWaveField,
  setWaveFieldKernel,
  syncWaveField,
  wavePhasePercent,
  withLiveWavePhase,
} from '@/scene/waterField';

import { loadKernel } from './helpers/kernel';

function store() {
  return useSceneStore.getState();
}

afterEach(() => {
  setWaveFieldKernel(null);
  store().replaceDocument(createDefaultDocument());
  resetWaveField();
});

/** The header `wave_phase` a written container parses back to. */
async function exportedPhase(document: SceneDocument): Promise<number> {
  const kernel = await loadKernel();
  const written = kernel.writeV4s(
    await containerBytesFromDocument(document, new MemoryBlobStore()),
  );
  const header = parseContainer(kernel.parseV4s(written)).meta.header;
  return Number(header.wave_phase);
}

describe('.V4S export of the live wave phase (W2)', () => {
  it('writes the advanced phase and leaves the store document alone', async () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    store().update((document) => {
      document.settings.wave_speed = 4;
      document.settings.wave_phase = 0;
    });
    syncWaveField();
    advanceWavePhase();
    const live = wavePhasePercent();
    expect(live).toBeCloseTo(25, 5);

    const document = store().document;
    const history = store().past.length;
    const exported = withLiveWavePhase(document);
    expect(exported).not.toBe(document);
    expect(exported.settings.wave_phase).toBe(live);

    // The file carries the float32 percent the expected global holds.
    expect(await exportedPhase(exported)).toBe(Math.fround(live));

    // No store write, no history entry, no phase reset.
    expect(store().document).toBe(document);
    expect(store().document.settings.wave_phase).toBe(0);
    expect(store().past).toHaveLength(history);
    expect(wavePhasePercent()).toBe(live);
  });

  it('returns the document itself, byte-identically, when nothing advanced', async () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    store().update((document) => {
      document.settings.wave_phase = 112;
    });
    syncWaveField();

    const document = store().document;
    const exported = withLiveWavePhase(document);
    expect(exported).toBe(document);

    const kernel = await loadKernel();
    const plain = kernel.writeV4s(
      await containerBytesFromDocument(document, new MemoryBlobStore()),
    );
    const afterSave = kernel.writeV4s(
      await containerBytesFromDocument(withLiveWavePhase(document), new MemoryBlobStore()),
    );
    expect(Buffer.from(afterSave).equals(Buffer.from(plain))).toBe(true);
    expect(Number(parseContainer(kernel.parseV4s(afterSave)).meta.header.wave_phase)).toBe(112);
  });

  it('reloads at the phase the render left off (no double advance)', async () => {
    setWaveFieldKernel({ waveHeights: async () => new Float32Array(0) });
    store().update((document) => {
      document.settings.wave_speed = 4;
      document.settings.wave_phase = 0;
    });
    syncWaveField();
    advanceWavePhase();
    advanceWavePhase();
    const live = wavePhasePercent();
    expect(live).toBeCloseTo(50, 5);

    const phase = await exportedPhase(withLiveWavePhase(store().document));
    const reopened = createDefaultDocument();
    reopened.settings.wave_speed = 4;
    reopened.settings.wave_phase = phase;
    store().replaceDocument(reopened);
    // The loaded percent is the live one, so the next render advances from
    // where this one stopped instead of replaying the last step.
    expect(wavePhasePercent()).toBeCloseTo(live, 4);
  });
});
