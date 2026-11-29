import { ProgressBar } from 'react95';
import styled from 'styled-components';

import type { KernelState } from '@/app/useKernel';
import type { ThemeMode } from '@/app/theme';
import { useColorMaps } from '@/scene/colorMaps';
import { useUiStore } from '@/scene/uiState';
import type { ViewportSize } from './Viewport';

const Bar = styled.footer`
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  padding: 2px 6px;
  background: ${({ theme }) => theme.app.statusBackground};
  border-top: 1px solid ${({ theme }) => theme.borderLight};
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
  min-height: 24px;
`;

const Cell = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Message = styled(Cell)`
  flex: 1 1 auto;
  color: ${({ theme }) => theme.canvasText};
`;

const Progress = styled.div`
  flex: none;
  width: 120px;
`;

/** The topo map's cursor readout keeps its column width, so nothing jumps. */
const Cursor = styled(Cell)`
  flex: none;
  min-width: 17ch;
  white-space: pre;
  font-variant-numeric: tabular-nums;
`;

const ErrorCell = styled(Cell)`
  flex: 0 1 auto;
  color: ${({ theme }) => theme.canvasText};
  font-weight: bold;
`;

const Divider = styled.span`
  flex: none;
  width: 1px;
  align-self: stretch;
  background: ${({ theme }) => theme.borderDark};
  opacity: 0.5;
`;

export interface StatusBarProps {
  message: string;
  /** 0–100, or null when idle. */
  progress: number | null;
  viewport: ViewportSize;
  kernel: KernelState;
  themeMode: ThemeMode;
}

/** Bottom status bar: message · progress · cursor/size · kernel version. */
export function StatusBar({ message, progress, viewport, kernel, themeMode }: StatusBarProps) {
  const cursor = useUiStore((state) => state.topoCursor);
  const colorMaps = useColorMaps();
  const kernelLabel =
    kernel.status === 'ready'
      ? `kernel ${kernel.version}`
      : kernel.status === 'error'
        ? `kernel error: ${kernel.error ?? 'unknown'}`
        : 'kernel starting…';

  return (
    <Bar role="status" aria-live="polite">
      <Message title={message}>{message}</Message>
      {progress === null ? null : (
        <Progress>
          <ProgressBar value={progress} hideValue aria-label="Progress" />
        </Progress>
      )}
      {colorMaps.status === 'error' ? (
        <>
          <Divider aria-hidden />
          <ErrorCell data-testid="status-colormaps" title={colorMaps.error ?? undefined}>
            colour maps failed: {colorMaps.error ?? 'unknown error'}
          </ErrorCell>
        </>
      ) : null}
      <Divider aria-hidden />
      <Cell data-testid="status-viewport">
        view {viewport.width}×{viewport.height} @ {viewport.dpr}x
      </Cell>
      <Divider aria-hidden />
      <Cursor data-testid="status-cursor" title="Topo map cursor: X, Y and terrain elevation">
        {cursor
          ? `X ${Math.round(cursor.x)}  Y ${Math.round(cursor.y)}  Z ${Math.round(cursor.elevation)} m`
          : 'cursor —'}
      </Cursor>
      <Divider aria-hidden />
      <Cell title={`Theme: ${themeMode}`}>theme {themeMode}</Cell>
      <Divider aria-hidden />
      <Cell data-testid="status-kernel">{kernelLabel}</Cell>
    </Bar>
  );
}
