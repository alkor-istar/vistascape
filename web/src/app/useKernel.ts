import { useEffect, useState } from 'react';

import { getKernelClient } from '@/kernel/singleton';

export type KernelStatus = 'starting' | 'ready' | 'error';

export interface KernelState {
  status: KernelStatus;
  version: string | null;
  error: string | null;
}

/**
 * Asks the worker for its version once, for the status bar. A failure is
 * reported, never thrown: the shell must stay usable without the kernel.
 */
export function useKernel(): KernelState {
  const [state, setState] = useState<KernelState>({
    status: 'starting',
    version: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    getKernelClient()
      .version()
      .then((version) => {
        if (!cancelled) setState({ status: 'ready', version, error: null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: 'error',
          version: null,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
