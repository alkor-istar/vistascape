/**
 * The detail mesh's GL buffer lifecycle (`DetailMeshBuffer`, `terrainMesh.ts`).
 *
 * This is the fail-safe half of the Quality `frsize-3` fix: a mesh the driver
 * cannot allocate must leave the buffer *empty* rather than a zero-byte
 * allocation that claims a 1.2 GB capacity, because the next frame then takes
 * the `bufferSubData` path into it and draws nothing for the rest of the page.
 * The fake context records every call, so the tests also pin that the fast path
 * is used exactly when it is safe and that an oversized buffer never reaches
 * `bufferData`.
 */
import { describe, expect, it } from 'vitest';

import type { Program } from '@/render/gpu/program';
import {
  DEFAULT_DETAIL_TRIANGLE_BUDGET,
  DETAIL_BUFFER_LIMIT_BYTES,
  DETAIL_VERTEX_BYTES,
  DETAIL_VERTEX_FLOATS,
  fitsDetailBuffer,
} from '@/render/detailMesh';
import { DetailMeshBuffer } from '@/render/terrainMesh';

type Call = [string, unknown[]];

/** A WebGL2 stand-in: constants are distinct numbers, every call is recorded. */
function fakeGl() {
  const calls: Call[] = [];
  const constants = new Map<string, number>();
  const state = { failNextBufferData: false, pendingError: null as number | null, nextId: 1 };
  /** A stable number for a GL constant, created on first use. */
  const constant = (name: string): number => {
    if (!constants.has(name)) constants.set(name, constants.size + 1);
    return constants.get(name)!;
  };
  const gl = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (/^[A-Z0-9_]+$/.test(prop)) return constant(prop);
        return (...args: unknown[]) => {
          calls.push([prop, args]);
          switch (prop) {
            case 'createBuffer':
              return { id: state.nextId++ };
            case 'bufferData': {
              if (state.failNextBufferData) {
                state.failNextBufferData = false;
                state.pendingError = constant('INVALID_VALUE');
              }
              return undefined;
            }
            case 'getError': {
              const error = state.pendingError ?? constant('NO_ERROR');
              state.pendingError = null;
              return error;
            }
            default:
              return undefined;
          }
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  const count = (name: string) => calls.filter(([n]) => n === name).length;
  /** The byte lengths passed to `bufferData` (and `bufferSubData`). */
  const sizes = (name: string) =>
    calls.filter(([n]) => n === name).map(([, args]) => (args[1] as ArrayBufferView).byteLength);
  return { gl, calls, state, count, sizes, constant };
}

/** `n` interleaved vertices (contents do not matter to the buffer). */
function mesh(n: number): Float32Array {
  return new Float32Array(n * DETAIL_VERTEX_FLOATS);
}

/** A program whose attribute locations are all absent (never reached here). */
const PROGRAM = { key: 'test', attribute: () => -1 } as unknown as Program;

describe('fitsDetailBuffer', () => {
  it('accepts the budget and rejects anything past the margin', () => {
    const budgetBytes = DEFAULT_DETAIL_TRIANGLE_BUDGET * 3 * DETAIL_VERTEX_BYTES;
    expect(fitsDetailBuffer(budgetBytes)).toBe(true);
    expect(fitsDetailBuffer(DETAIL_BUFFER_LIMIT_BYTES)).toBe(true);
    expect(fitsDetailBuffer(DETAIL_BUFFER_LIMIT_BYTES + 1)).toBe(false);
  });
});

describe('DetailMeshBuffer.upload', () => {
  it('allocates once and records the capacity, count and triangles', () => {
    const { gl, count, sizes } = fakeGl();
    const mesh3 = new DetailMeshBuffer(gl);
    expect(mesh3.upload(mesh(300), 300, 'a')).toBe(true);
    expect(mesh3.count).toBe(300);
    expect(mesh3.triangles).toBe(100);
    expect(mesh3.key).toBe('a');
    // The one allocation is exactly the vertex data (the subarray of `mesh`).
    expect(count('bufferData')).toBe(1);
    expect(sizes('bufferData')).toEqual([300 * DETAIL_VERTEX_BYTES]);
    expect(mesh3.upload(mesh(120), 120, 'b')).toBe(true);
    expect(mesh3.count).toBe(120);
    expect(mesh3.triangles).toBe(40);
  });

  it('reuses the allocation with bufferSubData for a smaller mesh', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    detail.upload(mesh(300), 300, 'a');
    detail.upload(mesh(120), 120, 'b');
    expect(count('bufferData')).toBe(1);
    expect(count('bufferSubData')).toBe(1);
  });

  it('reallocates when the mesh outgrows the capacity', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    detail.upload(mesh(120), 120, 'a');
    detail.upload(mesh(300), 300, 'b');
    expect(count('bufferData')).toBe(2);
    expect(count('bufferSubData')).toBe(0);
  });

  it('resets everything when the allocation fails, and recovers on the next upload', () => {
    const { gl, state, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    detail.upload(mesh(300), 300, 'a');
    state.failNextBufferData = true;
    // A mesh that needs a fresh allocation (larger than the current one) is
    // rejected by the driver: no capacity, no count, no key.
    expect(detail.upload(mesh(600), 600, 'b')).toBe(false);
    expect(detail.count).toBe(0);
    expect(detail.triangles).toBe(0);
    expect(detail.key).toBe('');
    expect(detail.bind(PROGRAM)).toBe(false);
    expect(detail.draw()).toBe(0);
    // The next (smaller) mesh must allocate again, not take the subdata path
    // into the dead buffer.
    expect(detail.upload(mesh(120), 120, 'c')).toBe(true);
    expect(detail.count).toBe(120);
    expect(detail.key).toBe('c');
    expect(count('bufferData')).toBe(3);
    expect(count('bufferSubData')).toBe(0);
  });

  it('does not blame a stale error on this upload', () => {
    const { gl, state, constant } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    // GL errors are a queue: the first preview frame after a scene load leaves
    // one pending (`placed.v4s`, 2026-11-22), and it used to reject the first
    // final frame's mesh so the frame drew sky only. Drain before attributing.
    state.pendingError = constant('INVALID_OPERATION');
    expect(detail.upload(mesh(300), 300, 'a')).toBe(true);
    expect(detail.count).toBe(300);
    expect(detail.triangles).toBe(100);
    expect(detail.key).toBe('a');
  });

  it('does not poison the next frame when a failed upload is followed by a smaller mesh', () => {
    const { gl, state, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    state.failNextBufferData = true;
    expect(detail.upload(mesh(300), 300, 'a')).toBe(false);
    // The regression: `capacity` used to keep the rejected size, so this
    // smaller mesh took bufferSubData into the empty buffer and drew nothing.
    expect(detail.upload(mesh(120), 120, 'b')).toBe(true);
    expect(detail.count).toBe(120);
    expect(count('bufferData')).toBe(2);
    expect(count('bufferSubData')).toBe(0);
  });

  it('rejects an oversized buffer before touching the GL state', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    detail.upload(mesh(120), 120, 'a');
    const oversized = {
      byteLength: DETAIL_BUFFER_LIMIT_BYTES + DETAIL_VERTEX_BYTES,
      subarray: () => {
        throw new Error('an oversized buffer must not be sliced');
      },
    } as unknown as Float32Array;
    expect(detail.upload(oversized, 6_100_000, 'huge')).toBe(false);
    expect(detail.count).toBe(0);
    expect(detail.triangles).toBe(0);
    expect(detail.key).toBe('');
    expect(count('bufferData')).toBe(1);
    // The previous allocation is gone: the next upload allocates again.
    expect(detail.upload(mesh(120), 120, 'b')).toBe(true);
    expect(count('bufferData')).toBe(2);
  });

  it('ignores a count past the end of the vertex data', () => {
    const { gl, sizes } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    expect(detail.upload(mesh(90), 300, 'a')).toBe(true);
    expect(detail.count).toBe(90);
    expect(sizes('bufferData')).toEqual([90 * DETAIL_VERTEX_BYTES]);
  });

  it('honours a caller limit smaller than the default cap', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    const limit = 300 * DETAIL_VERTEX_BYTES;
    expect(detail.upload(mesh(300), 300, 'a', limit)).toBe(true);
    expect(detail.upload(mesh(600), 600, 'b', limit)).toBe(false);
    expect(detail.count).toBe(0);
    expect(detail.key).toBe('');
    expect(count('bufferData')).toBe(1);
    expect(detail.upload(mesh(120), 120, 'c', limit)).toBe(true);
    expect(count('bufferData')).toBe(2);
  });

  it('keeps an empty mesh empty (key set so the renderer does not rebuild)', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    expect(detail.upload(new Float32Array(0), 0, 'empty')).toBe(false);
    expect(detail.count).toBe(0);
    expect(detail.key).toBe('empty');
    expect(count('bufferData')).toBe(0);
    expect(detail.bind(PROGRAM)).toBe(false);
    expect(detail.draw()).toBe(0);
  });
});

describe('DetailMeshBuffer with nothing uploaded', () => {
  it('binds and draws safely', () => {
    const { gl, count } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    expect(detail.bind(PROGRAM)).toBe(false);
    expect(detail.draw()).toBe(0);
    expect(count('drawArrays')).toBe(0);
    expect(count('createVertexArray')).toBe(0);
  });

  it('dispose forgets the mesh', () => {
    const { gl } = fakeGl();
    const detail = new DetailMeshBuffer(gl);
    detail.upload(mesh(300), 300, 'a');
    detail.dispose();
    expect(detail.count).toBe(0);
    expect(detail.triangles).toBe(0);
    expect(detail.key).toBe('');
    expect(detail.draw()).toBe(0);
  });
});
