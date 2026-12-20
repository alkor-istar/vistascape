import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { isModelType, modelIdOf } from '@/scene/document';
import {
  MODEL_BASE_SIZE,
  MODEL_CATALOG,
  clampModelScale,
  modelIdsIn,
  modelObjectType,
  parseGlb,
} from '@/scene/models';

/** A one-triangle GLB (Y-up, 2 m wide, 1 m tall, 0.5 m deep) with a base colour. */
function triangleGlb(): ArrayBuffer {
  const positions = new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0.5]);
  const bin = new Uint8Array(positions.buffer.slice(0));
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [10, 5, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.25, 1] } }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteLength: bin.length }],
    buffers: [{ byteLength: bin.length }],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4).fill(0x20);
  jsonPadded.set(jsonBytes);
  const total = 12 + 8 + jsonPadded.length + 8 + bin.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonPadded.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonPadded, 20);
  const at = 20 + jsonPadded.length;
  view.setUint32(at, bin.length, true);
  view.setUint32(at + 4, 0x004e4942, true);
  out.set(bin, at + 8);
  return out.buffer;
}

describe('bundled models', () => {
  it('lists the catalogue with unique ids and files', () => {
    expect(MODEL_CATALOG.length).toBeGreaterThan(0);
    expect(new Set(MODEL_CATALOG.map((entry) => entry.id)).size).toBe(MODEL_CATALOG.length);
    for (const entry of MODEL_CATALOG) expect(entry.file.endsWith('.glb')).toBe(true);
  });

  it('round-trips the object type', () => {
    const type = modelObjectType('trex');
    expect(isModelType(type)).toBe(true);
    expect(modelIdOf(type as `model:${string}`)).toBe('trex');
    expect(isModelType('house1')).toBe(false);
    expect(isModelType('model:')).toBe(false);
  });

  it('collects the placed ids once', () => {
    const objects = [
      { type: modelObjectType('trex'), cell: [1, 1], rotation: 0 },
      { type: modelObjectType('trex'), cell: [2, 1], rotation: 0 },
      { type: 'house1', cell: [3, 1], rotation: 0 },
    ] as const;
    expect(modelIdsIn({ objects: objects as never })).toEqual(['trex']);
  });

  it('clamps the size multiplier', () => {
    expect(clampModelScale(undefined)).toBe(1);
    expect(clampModelScale(Number.NaN)).toBe(1);
    expect(clampModelScale(1000)).toBe(50);
    expect(clampModelScale(0)).toBe(0.05);
  });

  it('parses a GLB into a Z-up, footprint-centred, base-resting mesh', () => {
    const model = parseGlb(triangleGlb());
    expect(model.primitives).toHaveLength(1);
    const primitive = model.primitives[0]!;
    expect(primitive.color).toEqual([1, 0.5, 0.25, 1]);
    expect(Array.from(primitive.indices)).toEqual([0, 0, 0].map((_, i) => i).slice(0, 3));
    const v = primitive.vertices;
    const xs = [v[0]!, v[8]!, v[16]!];
    const zs = [v[2]!, v[10]!, v[18]!];
    // The 2 m width is the largest extent → MODEL_BASE_SIZE, centred on x.
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(MODEL_BASE_SIZE);
    expect((Math.max(...xs) + Math.min(...xs)) / 2).toBeCloseTo(0);
    // glTF +Y (height) is the scene's +Z; the base rests on z = 0.
    expect(Math.min(...zs)).toBeCloseTo(0);
    expect(Math.max(...zs)).toBeCloseTo(MODEL_BASE_SIZE / 2);
  });

  it('parses every bundled model', () => {
    for (const entry of MODEL_CATALOG) {
      const bytes = readFileSync(`public/objects/${entry.file}`);
      const model = parseGlb(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
      expect(model.primitives.length).toBeGreaterThan(0);
      expect(model.radius).toBeGreaterThan(0);
      expect(model.halfSize.every((size) => size >= 0)).toBe(true);
      for (const primitive of model.primitives) {
        expect(primitive.vertices.every(Number.isFinite)).toBe(true);
        expect(primitive.image).not.toBeUndefined();
      }
    }
  });

  it('rejects non-GLB data', () => {
    expect(() => parseGlb(new ArrayBuffer(32))).toThrow(/glTF/);
  });
});
