import { getActiveTier } from '@/render/gpu/tierRuntime';

import { BIG_JOB_SAMPLES, createKernelClient, type KernelClient } from './client';

/** On the low tier an idle lane gives its WebAssembly memory back after this long. */
export const LOW_TIER_IDLE_RECYCLE_MS = 30_000;

let client: KernelClient | null = null;

/**
 * One kernel worker for the lifetime of the page. The worker is intentionally
 * never terminated: React StrictMode mounts effects twice in development and a
 * per-component worker would be killed mid-flight.
 */
export function getKernelClient(): KernelClient {
  client ??= createKernelClient({
    recycle: {
      bigJobSamples: BIG_JOB_SAMPLES,
      idleMs: () => (getActiveTier() === 'low' ? LOW_TIER_IDLE_RECYCLE_MS : null),
    },
  });
  return client;
}

/**
 * Dev-only handle the Playwright smoke test uses to drive the kernel directly
 * (`window.__VISTASCAPE__.kernel.ping(...)`). Stripped from production builds.
 */
export function installDebugHandle(): void {
  if (!import.meta.env.DEV) return;
  Object.defineProperty(globalThis, '__VISTASCAPE__', {
    value: { kernel: getKernelClient() },
    configurable: true,
    writable: false,
  });
}

export type { KernelClient };
