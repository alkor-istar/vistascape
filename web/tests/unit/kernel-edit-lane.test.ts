/**
 * `applyEdit` routing: a long-running edit kind (`kernel/editLanes.ts`) runs on
 * the generation lane with a token and progress, like `generate` — a cancel
 * rejects only it, another token's cancel re-issues it, and its input is
 * cloned (never moved) so the re-issue still has it. Every existing kind stays
 * on the main lane with its old arguments.
 *
 * No edit kind is long yet, so the routing table is mocked: `longKinds` stands
 * in for `GENERATION_LANE_EDIT_KINDS`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as EditLanes from '@/kernel/editLanes';
import type { TerrainEdit, TerrainGrid } from '@/scene/terrain';

interface PendingCall {
  worker: FakeWorker;
  method: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const calls: PendingCall[] = [];
const workers: FakeWorker[] = [];
const transferred: unknown[] = [];
const longKinds = new Set<string>();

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
  transfer: <T>(value: T) => {
    transferred.push(value);
    return value;
  },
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

vi.mock('@/kernel/editLanes', () => ({
  runsOnGenerationLane: (edit: { kind: string }) => longKinds.has(edit.kind),
}));

const { createKernelClient, isCancelledError } = await import('@/kernel/client');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const LONG: TerrainEdit = { kind: 'erode', iterations: 4 };
const SHORT: TerrainEdit = { kind: 'smooth' };

function grid(): TerrainGrid {
  return { width: 2, height: 2, data: new Int16Array(16).fill(7) };
}

function pending(method: string): PendingCall[] {
  return calls.filter((call) => call.method === method && !call.worker.terminated);
}

function laneOf(call: PendingCall): string | undefined {
  return call.worker.options.name;
}

beforeEach(() => {
  calls.length = 0;
  workers.length = 0;
  transferred.length = 0;
  longKinds.clear();
  longKinds.add('erode');
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('applyEdit lanes', () => {
  it('keeps a short edit on the main lane with its old arguments', async () => {
    const kernel = createKernelClient();
    const input = grid();
    const result = kernel.applyEdit(input, 5, SHORT, { token: 3, onProgress: () => undefined });
    await flush();
    const [call] = pending('applyEdit');
    expect(laneOf(call!)).toBe('vistascape-kernel');
    expect(call!.args).toEqual([input, 5, SHORT, false]);
    // A token on a short edit is not registered: cancelling it is a no-op.
    await kernel.cancelGeneration(3);
    expect(workers.some((worker) => worker.terminated)).toBe(false);
    call!.resolve({ result: grid(), input: null });
    await expect(result).resolves.toMatchObject({ width: 2, height: 2 });
  });

  it('runs a long edit on the generation lane with progress and token', async () => {
    const kernel = createKernelClient();
    const onProgress = vi.fn();
    const result = kernel.applyEdit(grid(), 5, LONG, { token: 11, onProgress });
    await flush();
    const [call] = pending('applyEdit');
    expect(laneOf(call!)).toBe('vistascape-kernel-generate');
    const [sent, seed, edit, transferInput, progress, token] = call!.args;
    expect([seed, edit, transferInput, token]).toEqual([5, LONG, false, 11]);
    (progress as (fraction: number) => void)(0.5);
    expect(onProgress).toHaveBeenCalledWith(0.5);
    // Cloned, not moved: nothing was put on a transfer list.
    expect(transferred).not.toContain(sent);
    expect((sent as TerrainGrid).data.byteLength).toBe(32);
    call!.resolve({ result: grid(), input: null });
    await expect(result).resolves.toMatchObject({ width: 2, height: 2 });
  });

  it('cancels a long edit without touching main-lane calls', async () => {
    const kernel = createKernelClient();
    const long = kernel.applyEdit(grid(), 1, LONG, { token: 4 });
    const short = kernel.applyEdit(grid(), 1, SHORT);
    await flush();
    await kernel.cancelGeneration(4);
    await expect(long).rejects.toSatisfy(isCancelledError);
    const [main] = pending('applyEdit');
    expect(laneOf(main!)).toBe('vistascape-kernel');
    main!.resolve({ result: grid(), input: null });
    await expect(short).resolves.toMatchObject({ width: 2 });
  });

  it('re-issues a long edit when another token is cancelled', async () => {
    const kernel = createKernelClient();
    const generation = kernel.generate({ kind: 'generated' } as never, { token: 1 });
    const input = grid();
    const edit = kernel.applyEdit(input, 2, LONG, { token: 2 });
    await flush();
    await kernel.cancelGeneration(1);
    await expect(generation).rejects.toSatisfy(isCancelledError);
    await flush();
    const [retried] = pending('applyEdit');
    expect(laneOf(retried!)).toBe('vistascape-kernel-generate');
    expect(retried!.args[5]).toBe(2);
    expect((retried!.args[0] as TerrainGrid).data).toEqual(input.data);
    retried!.resolve({ result: grid(), input: null });
    await expect(edit).resolves.toMatchObject({ width: 2 });
  });

  it('returns a private grid for a private input on either lane', async () => {
    const kernel = createKernelClient();
    const copy = kernel.privateGrid(grid());
    const long = kernel.applyEdit(copy, 0, LONG, { token: 6 });
    await flush();
    const longResult = grid();
    pending('applyEdit')[0]!.resolve({ result: longResult, input: null });
    expect(await long).toBe(longResult);
    // The long edit cloned its input: the private copy keeps its buffer.
    expect(copy.data.byteLength).toBe(32);

    // The result is private: the next (short) edit moves it.
    const next = kernel.applyEdit(longResult, 0, SHORT);
    await flush();
    const [call] = pending('applyEdit').slice(-1);
    expect(call!.args[3]).toBe(true);
    call!.resolve({ result: grid(), input: new ArrayBuffer(32) });
    await next;
  });
});

describe('the real routing table', () => {
  it('keeps every pre-existing edit kind on the main lane', async () => {
    const actual = await vi.importActual<typeof EditLanes>('@/kernel/editLanes');
    const kinds: TerrainEdit['kind'][] = [
      'fractalize',
      'stretch',
      'smooth',
      'erode',
      'enlargeAll',
      'enlargeSection',
      'shrink',
      'brush',
      'smudge',
      'verticalScale',
      'carve',
      'water',
    ];
    for (const kind of kinds) {
      expect(actual.GENERATION_LANE_EDIT_KINDS.has(kind)).toBe(false);
      expect(actual.runsOnGenerationLane({ kind } as TerrainEdit)).toBe(false);
    }
  });
});
