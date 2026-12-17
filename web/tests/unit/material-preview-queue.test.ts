/**
 * The Materials swatch scheduler: one patch per idle slice, newest request
 * first, redraw only when the stamp changes, retry while the renderer is
 * absent.
 */
import { describe, expect, it } from 'vitest';

import type { MaterialPatch } from '@/render/materialPatch';
import { createDefaultDocument } from '@/scene/document';
import { PATCH_SIZE, PreviewQueue, patchStamp } from '@/screens/materials/previewQueue';

function harness(ready = true) {
  const state = { ready, tasks: [] as (() => void)[], renders: [] as number[][] };
  const queue = new PreviewQueue({
    render: (slots, size) => {
      if (!state.ready) return null;
      state.renders.push([...slots]);
      return slots.map((slot): MaterialPatch => ({
        slot,
        size,
        rgba: new Uint8Array(size * size * 4),
      }));
    },
    toBitmap: async () => ({ width: PATCH_SIZE, height: PATCH_SIZE, close() {} }) as ImageBitmap,
    schedule: (task) => {
      state.tasks.push(task);
      return () => {
        state.tasks = state.tasks.filter((item) => item !== task);
      };
    },
  });
  /** Run one idle slice and let the bitmap conversion settle. */
  const slice = async () => {
    const task = state.tasks.shift();
    task?.();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { queue, state, slice };
}

describe('PreviewQueue', () => {
  it('draws at most one patch per idle slice, newest request first', async () => {
    const { queue, state, slice } = harness();
    queue.request(1, 'classic', 'a');
    queue.request(2, 'classic', 'a');
    queue.request(3, 'classic', 'a');
    expect(state.renders).toEqual([]);
    await slice();
    expect(state.renders).toEqual([[3]]);
    expect(queue.get(3, 'classic')).not.toBeNull();
    expect(queue.get(1, 'classic')).toBeNull();
    await slice();
    await slice();
    expect(state.renders).toEqual([[3], [2], [1]]);
    expect(queue.pendingCount()).toBe(0);
  });

  it('skips fresh patches and redraws a stale stamp, keeping the old bitmap meanwhile', async () => {
    const { queue, state, slice } = harness();
    queue.request(5, 'classic', 'one');
    await slice();
    queue.request(5, 'classic', 'one');
    expect(state.tasks.length).toBe(0);
    queue.request(5, 'classic', 'two');
    expect(queue.get(5, 'classic')).not.toBeNull();
    await slice();
    expect(state.renders).toEqual([[5], [5]]);
  });

  it('keeps Classic and Enhanced patches apart', async () => {
    const { queue, slice } = harness();
    queue.request(7, 'classic', 'x');
    queue.request(7, 'enhanced', 'x');
    await slice();
    await slice();
    expect(queue.get(7, 'classic')).not.toBeNull();
    expect(queue.get(7, 'enhanced')).not.toBeNull();
  });

  it('keeps the request while the renderer is not ready and retries on nudge', async () => {
    const { queue, state, slice } = harness(false);
    queue.request(9, 'classic', 's');
    await slice();
    expect(queue.pendingCount()).toBe(1);
    expect(state.tasks.length).toBe(0);
    state.ready = true;
    queue.nudge();
    await slice();
    expect(queue.pendingCount()).toBe(0);
    expect(queue.get(9, 'classic')).not.toBeNull();
  });

  it('does not retry a patch whose render throws', async () => {
    const tasks: (() => void)[] = [];
    let calls = 0;
    const queue = new PreviewQueue({
      render: () => {
        calls += 1;
        throw new Error('shader failed');
      },
      toBitmap: async () => null,
      schedule: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    queue.request(3, 'classic', 's');
    tasks.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(queue.pendingCount()).toBe(0);
    queue.request(3, 'classic', 's');
    expect(tasks.length).toBe(0);
  });

  it('notifies subscribers when a patch lands and stops after dispose', async () => {
    const { queue, state, slice } = harness();
    let seen = 0;
    queue.subscribe(() => (seen += 1));
    queue.request(4, 'classic', 's');
    await slice();
    expect(seen).toBe(1);
    expect(queue.getVersion()).toBe(1);
    queue.request(6, 'classic', 's');
    queue.dispose();
    expect(state.tasks.length).toBe(0);
    queue.request(8, 'classic', 's');
    expect(queue.pendingCount()).toBe(0);
  });
});

describe('patchStamp', () => {
  it('changes with the slot colour, the lighting and the feature key, not with other slots', () => {
    const document = createDefaultDocument();
    const base = patchStamp(document, 0x26, 'classic');
    expect(patchStamp(document, 0x26, 'classic')).toBe(base);
    expect(patchStamp(document, 0x26, 'enhanced')).not.toBe(base);

    const recoloured = structuredClone(document);
    recoloured.colours.slots[0x26]!.rgb = [1, 2, 3];
    expect(patchStamp(recoloured, 0x26, 'classic')).not.toBe(base);

    const lit = structuredClone(document);
    lit.settings.sun_azimuth += 10;
    expect(patchStamp(lit, 0x26, 'classic')).not.toBe(base);

    const other = structuredClone(document);
    other.colours.slots[0x27]!.rgb = [9, 9, 9];
    expect(patchStamp(other, 0x26, 'classic')).toBe(base);

    const sun = structuredClone(document);
    sun.colours.slots[0x4d]!.rgb = [9, 9, 9];
    expect(patchStamp(sun, 0x26, 'classic')).not.toBe(base);
  });
});
