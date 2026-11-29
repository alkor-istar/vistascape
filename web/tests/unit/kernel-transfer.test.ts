/**
 * The kernel boundary's grid handling (2026-11-24 copy pass).
 *
 *  - `privateGrid` copies once, and a grid-taking call **moves** that copy into
 *    the worker (one 8.4 MB / 33.6 MB copy saved per call) and hands the buffer
 *    back in the reply, so the copy is reusable;
 *  - everything else is still structured-cloned, so a caller that has not opted
 *    in keeps a readable grid for the whole call;
 *  - a call that fails leaves the private copy empty and makes the next call
 *    with it throw, instead of silently reading an empty grid.
 *
 * The fake lane's `transfer` really detaches the buffers (`structuredClone`
 * with a transfer list), which is what `postMessage` does for Comlink.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TerrainEdit, TerrainGrid } from '@/scene/terrain';

interface PendingCall {
  method: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const calls: PendingCall[] = [];

class FakeWorker {
  constructor(
    _url: URL,
    readonly options?: { name?: string },
  ) {}
  terminate(): void {}
  addEventListener(): void {}
}

vi.mock('comlink', () => ({
  // Moves the buffers, like `postMessage`'s transfer list: the caller's views
  // are detached and the receiver gets the bytes.
  transfer: <T>(value: T, transfers: readonly ArrayBuffer[]) =>
    structuredClone(value, { transfer: [...transfers] }),
  proxy: <T>(value: T) => value,
  wrap: () =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) =>
            new Promise((resolve, reject) => {
              calls.push({ method, args, resolve, reject });
            }),
      },
    ),
}));

const { createKernelClient } = await import('@/kernel/client');
const { GridRelay } = await import('@/kernel/relay');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A 2 × 2 working grid (4 × 4 = 16 buffer samples), filled with `base`. */
function makeGrid(base = 100): TerrainGrid {
  const data = new Int16Array(16);
  data.forEach((_value, index) => {
    data[index] = base + index;
  });
  return { width: 2, height: 2, data };
}

function pending(method: string): PendingCall[] {
  return calls.filter((call) => call.method === method);
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('kernel grid transfer', () => {
  it('privateGrid copies the samples and leaves the source alone', async () => {
    const kernel = createKernelClient();
    const source = makeGrid();
    const copy = kernel.privateGrid(source);
    expect(copy).not.toBe(source);
    expect(copy.data).not.toBe(source.data);
    expect(Array.from(copy.data)).toEqual(Array.from(source.data));
  });

  it('moves a private grid and reattaches the buffer from the reply', async () => {
    const kernel = createKernelClient();
    const source = makeGrid();
    const copy = kernel.privateGrid(source);
    const before = copy.data;
    const expected = Array.from(source.data);
    const colour = await (async () => {
      const run = kernel.colorMap(copy, '{}');
      await flush();
      const call = pending('colorMap')[0]!;
      expect(call.args[3]).toBe(true);
      // The grid the worker received is intact; the caller's copy is detached.
      const sent = call.args[0] as TerrainGrid;
      expect(sent.width).toBe(2);
      expect(Array.from(sent.data)).toEqual(Array.from(source.data));
      expect(copy.data.byteLength).toBe(0);
      // The source grid the renderer reads was never touched.
      expect(Array.from(source.data)).toEqual(expected);
      const result = new Uint8Array(16).fill(7);
      call.resolve({ result, input: sent.data.buffer });
      return run;
    })();
    expect(Array.from(colour)).toEqual(Array.from(new Uint8Array(16).fill(7)));
    // Reattached: same length, same samples, a new array object.
    expect(copy.data).not.toBe(before);
    expect(copy.data.length).toBe(16);
    expect(Array.from(copy.data)).toEqual(expected);
  });

  it('reuses the copy across calls (one copy for a batch)', async () => {
    const kernel = createKernelClient();
    const source = makeGrid();
    const copy = kernel.privateGrid(source);
    for (const method of ['colorMap', 'waveHeights', 'shadeMap'] as const) {
      const run =
        method === 'colorMap'
          ? kernel.colorMap(copy, '{}')
          : method === 'waveHeights'
            ? kernel.waveHeights(copy, '{}')
            : kernel.shadeMap(copy, '{}');
      await flush();
      const call = pending(method)[0]!;
      const sent = call.args[0] as TerrainGrid;
      expect(call.args[call.args.length - 1]).toBe(true);
      expect(Array.from(sent.data)).toEqual(Array.from(source.data));
      const result =
        method === 'shadeMap'
          ? new Uint16Array(16)
          : method === 'waveHeights'
            ? new Float32Array(16)
            : new Uint8Array(16);
      call.resolve({ result, input: sent.data.buffer });
      await run;
      expect(Array.from(copy.data)).toEqual(Array.from(source.data));
    }
  });

  it('clones a grid that was not made private and never detaches it', async () => {
    const kernel = createKernelClient();
    const grid = makeGrid();
    const data = grid.data;
    const run = kernel.colorMap(grid, '{}');
    await flush();
    const call = pending('colorMap')[0]!;
    expect(call.args[3]).toBe(false);
    expect(grid.data.byteLength).toBe(16 * 2);
    // The mock's transfer does the detaching, so a non-transferred argument is
    // cloned by `postMessage` in the real worker: here the argument is the grid.
    expect(call.args[0]).toBe(grid);
    call.resolve({ result: new Uint8Array(16), input: null });
    await run;
    expect(grid.data).toBe(data);
  });

  it('leaves the private copy empty after a rejection and fails loudly later', async () => {
    const kernel = createKernelClient();
    const source = makeGrid();
    const copy = kernel.privateGrid(source);
    const run = kernel.colorMap(copy, '{}');
    await flush();
    pending('colorMap')[0]!.reject(new Error('kernel disposed'));
    await expect(run).rejects.toThrow('kernel disposed');
    expect(copy.data.byteLength).toBe(0);
    // The source is untouched, so a relay can make a new copy.
    expect(Array.from(source.data)).toEqual(
      Array.from({ length: 16 }, (_value, index) => 100 + index),
    );
    await expect(kernel.colorMap(copy, '{}')).rejects.toThrow(/no buffer left/);
    // A fresh copy works again.
    const retry = kernel.privateGrid(source);
    const again = kernel.colorMap(retry, '{}');
    await flush();
    const call = pending('colorMap').at(-1)!;
    call.resolve({ result: new Uint8Array(16), input: (call.args[0] as TerrainGrid).data.buffer });
    await expect(again).resolves.toBeInstanceOf(Uint8Array);
  });

  it('serialises two calls on one copy instead of handing out a detached buffer', async () => {
    const kernel = createKernelClient();
    const copy = kernel.privateGrid(makeGrid());
    const expected = Array.from(copy.data);
    const first = kernel.colorMap(copy, '{}');
    await flush();
    const second = kernel.colorMap(copy, '{}');
    await flush();
    // The second call waits for the first: still one pending colour map.
    expect(pending('colorMap')).toHaveLength(1);
    const call = pending('colorMap')[0]!;
    call.resolve({ result: new Uint8Array(16), input: (call.args[0] as TerrainGrid).data.buffer });
    await first;
    await flush();
    expect(pending('colorMap')).toHaveLength(2);
    const next = pending('colorMap')[1]!;
    expect(Array.from((next.args[0] as TerrainGrid).data)).toEqual(expected);
    next.resolve({ result: new Uint8Array(16), input: (next.args[0] as TerrainGrid).data.buffer });
    await expect(second).resolves.toBeInstanceOf(Uint8Array);
  });

  it('gives up the buffer when the worker does not send it back', async () => {
    const kernel = createKernelClient();
    const copy = kernel.privateGrid(makeGrid());
    const run = kernel.colorMap(copy, '{}');
    await flush();
    pending('colorMap')[0]!.resolve({ result: new Uint8Array(16), input: null });
    await expect(run).rejects.toThrow(/did not send this private grid/);
    expect(copy.data.byteLength).toBe(0);
  });

  it('marks an edit result private when its input was private (the replay chain)', async () => {
    const kernel = createKernelClient();
    const priv = kernel.privateGrid(makeGrid());
    const edit: TerrainEdit = { kind: 'smooth' };
    const first = kernel.applyEdit(priv, 0, edit);
    await flush();
    const call1 = pending('applyEdit')[0]!;
    expect(call1.args[3]).toBe(true);
    const sent1 = call1.args[0] as TerrainGrid;
    const result1 = makeGrid(300);
    call1.resolve({ result: result1, input: sent1.data.buffer });
    await expect(first).resolves.toBe(result1);

    // The result is private now: the next edit moves it instead of cloning it.
    const second = kernel.applyEdit(result1, 0, edit);
    await flush();
    const call2 = pending('applyEdit')[1]!;
    expect(call2.args[3]).toBe(true);
    const sent2 = call2.args[0] as TerrainGrid;
    expect(result1.data.byteLength).toBe(0); // detached while out
    expect(Array.from(sent2.data)).toEqual(Array.from(makeGrid(300).data));
    const result2 = makeGrid(400);
    call2.resolve({ result: result2, input: sent2.data.buffer });
    await expect(second).resolves.toBe(result2);
    // Reattached: the chain's grid is usable again for the call after that.
    expect(Array.from(result1.data)).toEqual(Array.from(makeGrid(300).data));
  });

  it('clones an edit input that was not private, and never marks its result', async () => {
    const kernel = createKernelClient();
    const grid = makeGrid();
    const edit: TerrainEdit = { kind: 'smooth' };
    const run = kernel.applyEdit(grid, 0, edit);
    await flush();
    const call = pending('applyEdit')[0]!;
    expect(call.args[3]).toBe(false);
    const result = makeGrid(500);
    call.resolve({ result, input: null });
    await expect(run).resolves.toBe(result);
    // Not marked: a later call with it clones (the replay cache's entries stay
    // readable).
    const again = kernel.applyEdit(result, 0, edit);
    await flush();
    expect(pending('applyEdit')[1]!.args[3]).toBe(false);
    pending('applyEdit')[1]!.resolve({ result: makeGrid(), input: null });
    await again;
  });

  it('stops moving a grid once it is published with shareGrid', async () => {
    const kernel = createKernelClient();
    const priv = kernel.privateGrid(makeGrid());
    const edit: TerrainEdit = { kind: 'smooth' };
    const first = kernel.applyEdit(priv, 0, edit);
    await flush();
    const call = pending('applyEdit')[0]!;
    const sent = call.args[0] as TerrainGrid;
    const result = makeGrid(600);
    call.resolve({ result, input: sent.data.buffer });
    await first;

    // Published (it is about to become state.grid): the kernel clones it.
    kernel.shareGrid(result);
    const again = kernel.applyEdit(result, 0, edit);
    await flush();
    const next = pending('applyEdit')[1]!;
    expect(next.args[3]).toBe(false);
    // Never by identity: `Comlink.transfer` caches a transfer list per object
    // in a WeakMap that cannot be cleared, so the object that was private must
    // not be posted again (its cached list would detach the published grid).
    // A fresh wrapper is structured-cloned normally instead.
    expect(next.args[0]).not.toBe(result);
    expect(Array.from((next.args[0] as TerrainGrid).data)).toEqual(Array.from(result.data));
    expect(result.data.byteLength).toBe(16 * 2); // never detached
    next.resolve({ result: makeGrid(), input: null });
    await again;
  });

  it('refuses to copy a grid whose buffer is out in a call', async () => {
    const kernel = createKernelClient();
    const priv = kernel.privateGrid(makeGrid());
    const run = kernel.colorMap(priv, '{}');
    await flush();
    expect(() => kernel.privateGrid(priv)).toThrow(/buffer is out in a kernel call/);
    pending('colorMap')[0]!.resolve({
      result: new Uint8Array(16),
      input: (pending('colorMap')[0]!.args[0] as TerrainGrid).data.buffer,
    });
    await run;
  });
});

describe('grid relay', () => {
  /** A client seam that counts the copies it makes. */
  function countingKernel() {
    const copies: TerrainGrid[] = [];
    return {
      copies,
      privateGrid(grid: TerrainGrid): TerrainGrid {
        const copy = { width: grid.width, height: grid.height, data: grid.data.slice() };
        copies.push(copy);
        return copy;
      },
    };
  }

  it('copies once per source grid version', () => {
    const kernel = countingKernel();
    const relay = new GridRelay();
    const grid = makeGrid();
    const first = relay.kernelGrid(kernel, grid);
    const second = relay.kernelGrid(kernel, grid);
    expect(second).toBe(first);
    expect(kernel.copies).toHaveLength(1);
    // A new source object (a re-derived grid) is copied again.
    const next = makeGrid(200);
    expect(relay.kernelGrid(kernel, next)).not.toBe(first);
    expect(kernel.copies).toHaveLength(2);
    // So is the same object whose samples were swapped under it.
    grid.data = new Int16Array(16);
    expect(relay.kernelGrid(kernel, grid)).not.toBe(first);
    expect(kernel.copies).toHaveLength(3);
  });

  it('replaces a copy a failed call emptied', () => {
    const kernel = countingKernel();
    const relay = new GridRelay();
    const grid = makeGrid();
    const first = relay.kernelGrid(kernel, grid);
    first.data = new Int16Array(0);
    const healed = relay.kernelGrid(kernel, grid);
    expect(healed).not.toBe(first);
    expect(Array.from(healed.data)).toEqual(Array.from(grid.data));
    expect(kernel.copies).toHaveLength(2);
  });

  it('passes the source through when the kernel cannot copy (test seams)', () => {
    const relay = new GridRelay();
    const grid = makeGrid();
    expect(relay.kernelGrid({}, grid)).toBe(grid);
  });
});
