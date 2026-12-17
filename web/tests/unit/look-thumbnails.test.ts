/**
 * The look thumbnail scheduler (usability plan U7) with a fake render hook:
 * one render at a time, caching by (look, scene key), supersede and cancel,
 * and the shared resources released around a batch (including on error).
 */
import { describe, expect, it, vi } from 'vitest';

import { createThumbnailer, type ThumbnailEffects } from '@/app/lookThumbnails';
import type { LookPreset } from '@/scene/document';

const look = (id: string, haze = 1): LookPreset => ({ id, label: id, settings: { haze } });

function harness(overrides: Partial<ThumbnailEffects> = {}) {
  const log: string[] = [];
  let scene = 'rev1';
  let active = 0;
  let maxActive = 0;
  const effects: ThumbnailEffects = {
    sceneKey: () => scene,
    idle: (task) => {
      const handle = setTimeout(task, 0);
      return () => clearTimeout(handle);
    },
    begin: async () => {
      log.push('begin');
    },
    end: () => {
      log.push('end');
    },
    render: async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      log.push(`render:${item.id}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return `data:${item.id}:${scene}`;
    },
    ...overrides,
  };
  return {
    thumbs: createThumbnailer(effects),
    log,
    setScene: (next: string) => {
      scene = next;
    },
    maxActive: () => maxActive,
  };
}

describe('look thumbnails', () => {
  it('renders each look once, serially, and caches the result', async () => {
    const { thumbs, log, maxActive } = harness();
    const looks = [look('a'), look('b'), look('c')];
    thumbs.request(looks);
    await thumbs.settled();
    expect(log).toEqual(['begin', 'render:a', 'render:b', 'render:c', 'end']);
    expect(maxActive()).toBe(1);
    expect(thumbs.get(looks[1]!)).toBe('data:b:rev1');

    // Cached: a second request renders nothing and takes no resources.
    thumbs.request(looks);
    await thumbs.settled();
    expect(log).toHaveLength(5);
  });

  it('keys the cache by the document revision and by the look content', async () => {
    const { thumbs, log, setScene } = harness();
    const a = look('a');
    thumbs.request([a]);
    await thumbs.settled();
    setScene('rev2');
    expect(thumbs.get(a)).toBeUndefined();
    thumbs.request([a]);
    await thumbs.settled();
    expect(thumbs.get(a)).toBe('data:a:rev2');
    // The same id with different content is a different thumbnail.
    expect(thumbs.get(look('a', 99))).toBeUndefined();
    expect(log.filter((entry) => entry.startsWith('render:'))).toHaveLength(2);
  });

  it('a newer request supersedes the queue', async () => {
    const { thumbs, log } = harness();
    thumbs.request([look('a'), look('b'), look('c')]);
    // Let the first render start, then replace the queue.
    await new Promise((resolve) => setTimeout(resolve, 2));
    thumbs.request([look('z')]);
    await thumbs.settled();
    const rendered = log.filter((entry) => entry.startsWith('render:'));
    expect(rendered).toContain('render:z');
    expect(rendered).not.toContain('render:c');
    // Every batch that began also ended.
    expect(log.filter((entry) => entry === 'begin')).toHaveLength(
      log.filter((entry) => entry === 'end').length,
    );
  });

  it('cancel drops the queue and releases the resources', async () => {
    const { thumbs, log } = harness();
    thumbs.request([look('a'), look('b'), look('c')]);
    await new Promise((resolve) => setTimeout(resolve, 2));
    thumbs.cancel();
    await thumbs.settled();
    expect(log.filter((entry) => entry.startsWith('render:')).length).toBeLessThan(3);
    expect(log.at(-1)).toBe('end');
  });

  it('does not cache a frame the scene moved on from', async () => {
    let finish: () => void = () => undefined;
    let started: () => void = () => undefined;
    const rendering = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { thumbs, setScene } = harness({
      render: async (item) => {
        started();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return `data:${item.id}`;
      },
    });
    const a = look('a');
    thumbs.request([a]);
    await rendering;
    setScene('rev9');
    finish();
    await thumbs.settled();
    expect(thumbs.get(a)).toBeUndefined();
  });

  it('survives a failing render and still ends the batch', async () => {
    const { thumbs, log } = harness({
      render: async (item) => {
        if (item.id === 'bad') throw new Error('boom');
        return `data:${item.id}`;
      },
    });
    const looks = [look('bad'), look('good')];
    thumbs.request(looks);
    await thumbs.settled();
    expect(thumbs.get(looks[0]!)).toBeUndefined();
    expect(thumbs.get(looks[1]!)).toBe('data:good');
    expect(log.at(-1)).toBe('end');
  });

  it('notifies subscribers as thumbnails land', async () => {
    const { thumbs } = harness();
    const listener = vi.fn();
    const unsubscribe = thumbs.subscribe(listener);
    thumbs.request([look('a'), look('b')]);
    await thumbs.settled();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
