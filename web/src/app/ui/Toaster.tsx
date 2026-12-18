/**
 * The toast stack (S2): fixed top-right, above dialogs, dismissible, announced
 * politely. Error toasts persist until dismissed; info/success fade after a few
 * seconds. The status bar keeps the same message, so nothing is lost when a
 * toast goes away.
 */
import { useEffect } from 'react';
import styled from 'styled-components';

import { Button } from './Button';
import { useToasts, type Toast, type ToastTone } from './toasts';

/** How long a toast stays before it dismisses itself (errors stay). */
export const TOAST_DURATION_MS: Record<ToastTone, number | null> = {
  info: 6000,
  success: 5000,
  error: null,
};

const Wrap = styled.div`
  position: fixed;
  top: 34px;
  right: 12px;
  z-index: 950;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  max-width: min(360px, calc(100vw - 24px));
  pointer-events: none;
`;

const Item = styled.div<{ $tone: ToastTone }>`
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  border: 1px solid ${({ theme }) => theme.borderDarkest};
  border-left: 4px solid
    ${({ $tone, theme }) =>
      $tone === 'error' ? '#a33b32' : $tone === 'success' ? '#3f7a4b' : theme.app.accent};
  box-shadow: 3px 3px 0 rgba(0, 0, 0, 0.3);
`;

const Body = styled.div`
  flex: 1 1 auto;
  min-width: 0;
`;

const Message = styled.p`
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
`;

const Detail = styled.p`
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.4;
  color: ${({ theme }) => theme.app.textMuted};
  overflow-wrap: anywhere;
`;

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  const duration = toast.sticky ? null : TOAST_DURATION_MS[toast.tone];
  useEffect(() => {
    if (duration === null) return;
    const timer = globalThis.setTimeout(() => onDismiss(toast.id), duration);
    return () => globalThis.clearTimeout(timer);
  }, [duration, onDismiss, toast.id]);

  return (
    <Item
      $tone={toast.tone}
      role="status"
      aria-live="polite"
      data-testid="toast"
      data-tone={toast.tone}
    >
      <Body>
        <Message>{toast.message}</Message>
        {toast.detail ? <Detail>{toast.detail}</Detail> : null}
        {toast.action ? (
          <Button
            size="sm"
            style={{ marginTop: 4 }}
            data-testid="toast-action"
            onClick={() => {
              toast.action?.onClick();
              onDismiss(toast.id);
            }}
          >
            {toast.action.label}
          </Button>
        ) : null}
      </Body>
      <Button
        size="sm"
        square
        title="Dismiss notification"
        aria-label={`Dismiss notification: ${toast.message}`}
        onClick={() => onDismiss(toast.id)}
      >
        ✕
      </Button>
    </Item>
  );
}

/** The live notification stack; renders nothing when there is nothing to say. */
export function Toaster() {
  const { toasts, dismiss } = useToasts();
  if (toasts.length === 0) return null;
  return (
    <Wrap role="region" aria-label="Notifications" data-testid="toaster">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </Wrap>
  );
}
