import { createKernelClient, type KernelClient } from './client';

let client: KernelClient | null = null;

/**
 * One kernel worker for the lifetime of the page. The worker is intentionally
 * never terminated: React StrictMode mounts effects twice in development and a
 * per-component worker would be killed mid-flight.
 */
export function getKernelClient(): KernelClient {
  client ??= createKernelClient();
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
