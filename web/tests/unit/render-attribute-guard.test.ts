/**
 * RV13: `bindAttributes` skips absent attribute locations.
 *
 * A shader edit that lets the compiler drop an attribute makes
 * `getAttribLocation` return −1; passing that to `enableVertexAttribArray` /
 * `vertexAttribPointer` / `vertexAttribDivisor` is `INVALID_VALUE`. The tree
 * and house passes now guard it like `terrainMesh.ts` does.
 *
 * Rebinding the VAOs to another program must also clear the previous
 * program's state. Firefox packs the shadow depth program's fewer attributes
 * densely (tree aPos/aScale at 3/4, where the lit program has aNormal/aMode),
 * so a stale divisor of 1 left the lit pass reading per-vertex data per
 * instance, out of range, and WebGL dropped every textured-tree draw.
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

  /** A program whose attribute locations come from a name → location map. */
  const programWith = (key: string, locations: Record<string, number>) =>
    ({ key, attribute: (name: string) => locations[name] ?? -1 }) as unknown as Program;

  /** Replay the recorded calls into per-VAO `{enabled, divisor}` state. */
  function vaoState(
    calls: readonly Call[],
  ): Map<unknown, Map<number, { enabled: boolean; divisor: number }>> {
    const vaos = new Map<unknown, Map<number, { enabled: boolean; divisor: number }>>();
    let current: Map<number, { enabled: boolean; divisor: number }> | null = null;
    const slot = (location: number) => {
      if (!current) throw new Error('attribute call with no VAO bound');
      let entry = current.get(location);
      if (!entry) current.set(location, (entry = { enabled: false, divisor: 0 }));
      return entry;
    };
    for (const [name, args] of calls) {
      if (name === 'bindVertexArray') {
        if (args[0] === null) current = null;
        else {
          if (!vaos.has(args[0])) vaos.set(args[0], new Map());
          current = vaos.get(args[0])!;
        }
      } else if (name === 'enableVertexAttribArray') slot(args[0] as number).enabled = true;
      else if (name === 'disableVertexAttribArray') slot(args[0] as number).enabled = false;
      else if (name === 'vertexAttribDivisor') slot(args[0] as number).divisor = args[1] as number;
    }
    return vaos;
  }

  /** Each VAO enables exactly `expected` (location → divisor) and nothing else. */
  function expectVaos(calls: readonly Call[], expected: Record<number, number>): void {
    const vaos = vaoState(calls);
    expect(vaos.size).toBeGreaterThan(0);
    for (const state of vaos.values()) {
      const enabled = Object.fromEntries(
        [...state].filter(([, entry]) => entry.enabled).map(([l, entry]) => [l, entry.divisor]),
      );
      expect(enabled).toEqual(expected);
    }
  }

  it('resets divisors and disables leftovers when the tree program changes', () => {
    const fake = fakeGl();
    const renderer = new TreeRenderer(fake.gl);
    renderer.setTemplates(packedTreeTemplates(2), 'trees');
    const bind = (p: Program) =>
      (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(p);
    // Firefox's depth program, then the lit one (the Enhanced frame order).
    bind(programWith('depth', { aLocal: 0, aSlot: 1, aUv: 2, aPos: 3, aScale: 4, aYaw: 5 }));
    bind(
      programWith('lit', {
        aLocal: 0,
        aSlot: 1,
        aUv: 2,
        aNormal: 3,
        aMode: 4,
        aPos: 5,
        aScale: 6,
        aJitter: 7,
        aYaw: 8,
      }),
    );
    expectVaos(fake.calls, { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 1, 6: 1, 7: 1, 8: 1 });
    // And back: the lit program's aJitter (7) and aYaw (8) slots are dropped.
    bind(programWith('depth', { aLocal: 0, aSlot: 1, aUv: 2, aPos: 3, aScale: 4, aYaw: 5 }));
    expectVaos(fake.calls, { 0: 0, 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 });
  });

  it('resets divisors and disables leftovers when the house program changes', () => {
    const fake = fakeGl();
    const renderer = new HouseRenderer(fake.gl);
    renderer.setTemplates(packedHouseTemplates(2), 'houses');
    const bind = (p: Program) =>
      (renderer as unknown as { bindAttributes(p: Program): void }).bindAttributes(p);
    bind(programWith('depth', { aLocal: 0, aBase: 1, aScale: 2, aRot: 3 }));
    bind(
      programWith('lit', {
        aLocal: 0,
        aNormal: 1,
        aFace: 2,
        aUv: 3,
        aBase: 4,
        aScale: 5,
        aCode: 6,
        aJitter: 7,
        aRot: 8,
      }),
    );
    expectVaos(fake.calls, { 0: 0, 1: 0, 2: 0, 3: 0, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 });
  });
});
