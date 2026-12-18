/**
 * Transient notifications (S2): a small module-level store plus the `Toaster`
 * renderer. Errors and successes that the status bar reports only as a line of
 * text also surface here, so a failed save/render/import is visible wherever
 * the user's eyes are (another screen, the Image window, a drawer).
 *
 * The status line keeps its text: a toast is an announcement, never the only
 * copy of an error. `error` toasts therefore do not auto-dismiss — the user
 * closes them — while info/success toasts do.
 */
import { create } from 'zustand';

export type ToastTone = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  tone: ToastTone;
  /** One line: what happened. */
  message: string;
  /** The exception text or the reason, shown under the message. */
  detail?: string;
  /** A button on the toast (for example "Reload"); it dismisses the toast. */
  action?: { label: string; onClick: () => void };
  /** Stay until dismissed or acted on, whatever the tone. */
  sticky?: boolean;
}

/** How many notifications stay stacked; older ones drop off the top. */
export const MAX_TOASTS = 4;

export interface ToastState {
  toasts: readonly Toast[];
  /** Add a toast; returns its id. */
  push: (toast: Omit<Toast, 'id'>) => number;
  dismiss: (id: number) => void;
  clear: () => void;
}

let nextId = 1;

export const useToastStore = create<ToastState>()((set, get) => ({
  toasts: [],
  push: (toast) => {
    const id = nextId;
    nextId += 1;
    const toasts = [...get().toasts, { ...toast, id }].slice(-MAX_TOASTS);
    set({ toasts });
    return id;
  },
  dismiss: (id) => set({ toasts: get().toasts.filter((toast) => toast.id !== id) }),
  clear: () => set({ toasts: [] }),
}));

/** Imperative helpers for callbacks outside React (render/save handlers, store subscriptions). */
export function pushToast(toast: Omit<Toast, 'id'>): number {
  return useToastStore.getState().push(toast);
}

export function dismissToast(id: number): void {
  useToastStore.getState().dismiss(id);
}

export function clearToasts(): void {
  useToastStore.getState().clear();
}

/** The toast list plus the dismiss action; components subscribe with `useToasts`. */
export function useToasts(): {
  toasts: readonly Toast[];
  dismiss: (id: number) => void;
  clear: () => void;
} {
  const toasts = useToastStore((state) => state.toasts);
  return {
    toasts,
    dismiss: useToastStore.getState().dismiss,
    clear: useToastStore.getState().clear,
  };
}
