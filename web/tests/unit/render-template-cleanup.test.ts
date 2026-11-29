/**
 * RV12: tree and house template creation cleans up a failed attempt's GL
 * objects.
 *
 * The old `setTemplates` loop `continue`d after a driver refusal (or let an
 * upload throw) without deleting the VAO/buffers it had already created. The
 * helper must delete them before skipping or rethrowing.
 */
import { describe, expect, it } from 'vitest';

import { HouseRenderer, HOUSE_VERTEX_FLOATS } from '@/render/houses';
import { TEMPLATE_VERTEX_FLOATS, TreeRenderer } from '@/render/trees';

import { fakeGl } from './helpers/glFake';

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

describe('template creation cleanup (RV12)', () => {
  it('deletes the tree objects created before a driver refusal', () => {
    const fake = fakeGl();
    const renderer = new TreeRenderer(fake.gl);
    // createVertexArray, createBuffer (vertex), then the index buffer fails.
    fake.state.failCreateAt = 3;
    renderer.setTemplates(packedTreeTemplates(), 'trees');

    expect(fake.count('deleteVertexArray')).toBe(1);
    // The vertex and instance buffers were created before the index buffer
    // failed (all four `create` calls run before the null check).
    expect(fake.count('deleteBuffer')).toBe(2);
  });

  it('deletes the tree objects when an upload throws, then rethrows', () => {
    const fake = fakeGl();
    const renderer = new TreeRenderer(fake.gl);
    fake.state.throwBufferData = true;
    expect(() => renderer.setTemplates(packedTreeTemplates(), 'trees')).toThrow(
      'bufferData refused',
    );

    // All four objects (VAO + three buffers) existed before the first upload.
    expect(fake.count('deleteVertexArray')).toBe(1);
    expect(fake.count('deleteBuffer')).toBe(3);
  });

  it('deletes the house objects created before a driver refusal', () => {
    const fake = fakeGl();
    const renderer = new HouseRenderer(fake.gl);
    // VAO, vertex, index, then the instance buffer fails.
    fake.state.failCreateAt = 4;
    renderer.setTemplates(packedHouseTemplates(), 'houses');

    expect(fake.count('deleteVertexArray')).toBe(1);
    // Vertex, instance and rotation buffers were created; only the index one
    // was refused.
    expect(fake.count('deleteBuffer')).toBe(3);
  });

  it('deletes the house objects when an upload throws, then rethrows', () => {
    const fake = fakeGl();
    const renderer = new HouseRenderer(fake.gl);
    fake.state.throwBufferData = true;
    expect(() => renderer.setTemplates(packedHouseTemplates(), 'houses')).toThrow(
      'bufferData refused',
    );

    expect(fake.count('deleteVertexArray')).toBe(1);
    expect(fake.count('deleteBuffer')).toBe(4);
  });
});
