/**
 * RV13: `bindAttributes` skips absent attribute locations.
 *
 * A shader edit that lets the compiler drop an attribute makes
 * `getAttribLocation` return −1; passing that to `enableVertexAttribArray` /
 * `vertexAttribPointer` / `vertexAttribDivisor` is `INVALID_VALUE`. The tree
 * and house passes now guard it like `terrainMesh.ts` does.
 */
import { describe, expect, it } from 'vitest';

import type { Program } from '@/render/gpu/program';
import { HouseRenderer, HOUSE_VERTEX_FLOATS } from '@/render/houses';
import { TEMPLATE_VERTEX_FLOATS, TreeRenderer } from '@/render/trees';

import { fakeGl, type Call } from './helpers/glFake';

/** One tree template: three vertices, a triangle. */
function packedTreeTemplates(count = 1): Float32Array {
  const out = [4, count];
  for (let index = 0; index < count; index += 1) {
    out.push(0, 4, 0, 0, 3, 3);
    out.push(...new Array<number>(3 * TEMPLATE_VERTEX_FLOATS).fill(0));
    out.push(0, 1, 2);
  }
  return Float32Array.from(out);
}

/** One house template: three vertices, a triangle. */
function packedHouseTemplates(count = 1): Float32Array {
  const out = [1, count];
  for (let index = 0; index < count; index += 1) {
    out.push(index, 1, 3, 3);
    out.push(...new Array<number>(3 * HOUSE_VERTEX_FLOATS).fill(0));
    out.push(0, 1, 2);
  }
  return Float32Array.from(out);
}

const missingProgram = {
  key: 'missing',
  attribute: () => -1,
} as unknown as Program;

const presentProgram = {
  key: 'present',
  attribute: () => 0,
} as unknown as Program;

const badLocationCalls = (calls: readonly Call[]) =>
  calls.filter(
    ([name, args]) =>
      (name === 'enableVertexAttribArray' ||
        name === 'vertexAttribPointer' ||
        name === 'vertexAttribDivisor') &&
      args[0] === -1,
  );

describe('attribute binding (RV13)', () => {
  it('skips absent tree attribute locations', () => {
    const fake = fakeGl();
    const renderer = new TreeRenderer(fake.gl);
    renderer.setTemplates(packedTreeTemplates(), 'trees');
    const start = fake.calls.length;
    (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(missingProgram);
    expect(badLocationCalls(fake.calls.slice(start))).toEqual([]);
  });

  it('still binds present tree attribute locations', () => {
    const fake = fakeGl();
    const renderer = new TreeRenderer(fake.gl);
    renderer.setTemplates(packedTreeTemplates(), 'trees');
    const start = fake.calls.length;
    (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(presentProgram);
    expect(fake.calls.slice(start).some(([name]) => name === 'enableVertexAttribArray')).toBe(true);
  });

  it('skips absent house attribute locations', () => {
    const fake = fakeGl();
    const renderer = new HouseRenderer(fake.gl);
    renderer.setTemplates(packedHouseTemplates(), 'houses');
    const start = fake.calls.length;
    (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(missingProgram);
    expect(badLocationCalls(fake.calls.slice(start))).toEqual([]);
  });

  it('still binds present house attribute locations', () => {
    const fake = fakeGl();
    const renderer = new HouseRenderer(fake.gl);
    renderer.setTemplates(packedHouseTemplates(), 'houses');
    (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(presentProgram);
    expect(fake.count('enableVertexAttribArray')).toBeGreaterThan(0);
  });
});
