// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ENHANCED_FEATURES,
  resolveFeatures,
  type EnhancedFeatureId,
} from '@/render/features';
import { FEATURE_MAP, featuresForSlot } from '@/scene/materialFeatures';

const on = resolveFeatures(true);
const off = resolveFeatures(false);
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

describe('material feature map', () => {
  it('decides every Enhanced feature', () => {
    for (const id of Object.keys(DEFAULT_ENHANCED_FEATURES) as EnhancedFeatureId[]) {
      expect(id in FEATURE_MAP, `${id} has no slot mapping`).toBe(true);
    }
    expect(Object.keys(FEATURE_MAP).sort()).toEqual(Object.keys(DEFAULT_ENHANCED_FEATURES).sort());
  });

  it('every chip a flag maps to exists for some slot', () => {
    const present = new Set<string>();
    for (let slot = 0; slot < 256; slot += 1) {
      for (const row of featuresForSlot(slot, on, {
        enhanced: true,
        flare: true,
        textured: true,
      })) {
        present.add(row.id);
      }
    }
    for (const chip of Object.values(FEATURE_MAP)) {
      if (chip) expect(present.has(chip), chip).toBe(true);
    }
  });

  it('terrain slots read Phong and roughness; triplanar needs a texture', () => {
    const plain = featuresForSlot(0x2b, on, { enhanced: true, flare: false, textured: false });
    expect(ids(plain)).toEqual(
      expect.arrayContaining(['phong', 'roughness', 'flare', 'toneMapping', 'shadowMaps']),
    );
    expect(ids(plain)).not.toContain('triplanar');
    const textured = featuresForSlot(0x2b, on, { enhanced: true, flare: false, textured: true });
    expect(ids(textured)).toContain('triplanar');
    expect(plain.find((row) => row.id === 'phong')!.reads).toEqual([
      'phong_intensity',
      'phong_sharpness',
    ]);
  });

  it('Classic greys the Enhanced-only rows and names plain Phong', () => {
    const rows = featuresForSlot(0x33, off, { enhanced: false, flare: true, textured: false });
    const phong = rows.find((row) => row.id === 'phong')!;
    expect(phong.label).toBe('Phong highlight');
    expect(phong.active).toBe(true);
    const reflection = rows.find((row) => row.id === 'waterReflection')!;
    expect(reflection.active).toBe(false);
    expect(reflection.needsEnhanced).toBe(true);
    expect(rows.find((row) => row.id === 'flare')!.active).toBe(true);
  });

  it('haze slots feed aerial perspective and the cloud slot cloud detail', () => {
    const ctx = { enhanced: true, flare: false, textured: false };
    expect(ids(featuresForSlot(0x1a, on, ctx))).toContain('aerialPerspective');
    expect(ids(featuresForSlot(0x4c, on, ctx))).toContain('cloudDetail');
    expect(ids(featuresForSlot(0x2b, on, ctx))).not.toContain('aerialPerspective');
  });
});
