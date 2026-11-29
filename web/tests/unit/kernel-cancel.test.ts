/**
 * Kernel cancel isolation (review 2026-11-24): cancelling a generation
 * terminates a worker, because the kernel runs synchronously. That teardown
 * must only reject the cancelled generation — calls on the main lane (the
 * atmosphere tables, colour maps, file parsing) and other generations survive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface PendingCall {
  worker: FakeWorker;
  method: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const calls: PendingCall[] = [];
const workers: FakeWorker[] = [];

class FakeWorker {
  terminated = false;
  constructor(
    _url: URL,
    readonly options: { name?: string },
  ) {
    workers.push(this);
  }
  terminate(): void {
    this.terminated = true;
  }
  addEventListener(): void {}
}

vi.mock('comlink', () => ({
  transfer: <T>(value: T) => value,
  proxy: <T>(value: T) => value,
  wrap: (worker: FakeWorker) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) =>
            new Promise((resolve, reject) => {
              calls.push({ worker, method, args, resolve, reject });
            }),
      },
    ),
}));

const { createKernelClient, isCancelledError } = await import('@/kernel/client');

const source = { kind: 'generated' } as never;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function pending(method: string): PendingCall[] {
  return calls.filter((call) => call.method === method && !call.worker.terminated);
}

beforeEach(() => {
  calls.length = 0;
  workers.length = 0;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('kernel cancel', () => {
  it('rejects only the cancelled generation; main-lane calls survive', async () => {
    const kernel = createKernelClient();
    const generation = kernel.generate(source, { token: 7 });
    const stars = kernel.starMap(3);
    await flush();
    expect(pending('generate')).toHaveLength(1);
    expect(pending('starMap')).toHaveLength(1);
    // Two workers: generation never shares one with the other calls.
    expect(pending('generate')[0]!.worker).not.toBe(pending('starMap')[0]!.worker);

    await kernel.cancelGeneration(7);
    await expect(generation).rejects.toSatisfy(isCancelledError);

    const starWorker = pending('starMap')[0]!;
    expect(starWorker.worker.terminated).toBe(false);
    starWorker.resolve(new Uint8Array([1, 2, 3]));
    await expect(stars).resolves.toEqual(new Uint8Array([1, 2, 3]));
  });

  it('re-issues another token’s generation on the fresh worker', async () => {
    const kernel = createKernelClient();
    const superseded = kernel.generate(source, { token: 1 });
    const current = kernel.generate(source, { token: 2 });
    await flush();
    const first = pending('generate');
    expect(first).toHaveLength(2);
    const oldWorker = first[0]!.worker;

    await kernel.cancelGeneration(1);
    await expect(superseded).rejects.toSatisfy(isCancelledError);
    await flush();
    expect(oldWorker.terminated).toBe(true);
    // Token 2 was re-sent, once, to a new worker.
    const retried = pending('generate');
    expect(retried).toHaveLength(1);
    expect(retried[0]!.worker).not.toBe(oldWorker);
    expect(retried[0]!.args[2]).toBe(2);
    retried[0]!.resolve('grid');
    await expect(current).resolves.toBe('grid');
  });

  it('ignores a cancel for a token that is not running', async () => {
    const kernel = createKernelClient();
    const generation = kernel.generate(source, { token: 5 });
    await flush();
    await kernel.cancelGeneration(6);
    await kernel.cancelGeneration(0);
    expect(workers.some((worker) => worker.terminated)).toBe(false);
    pending('generate')[0]!.resolve('grid');
    await expect(generation).resolves.toBe('grid');
  });

  it('dispose still rejects everything', async () => {
    const kernel = createKernelClient();
    const generation = kernel.generate(source, { token: 9 });
    const stars = kernel.starMap(1);
    await flush();
    kernel.dispose();
    await expect(generation).rejects.toThrow('kernel disposed');
    await expect(stars).rejects.toThrow('kernel disposed');
  });
});
