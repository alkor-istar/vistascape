import type { HTMLAttributes, ReactNode } from 'react';
import { css, styled } from 'styled-components';

/**
 * `display: flex; flex-direction: column` plus zero min-sizes, so nested panes
 * shrink instead of overflowing their parent. Exported as a snippet for hosts
 * that must stay a react95 component (`styled(Frame)`, `styled(TabBody)`, …).
 */
export const stackCss = css`
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
`;

const Root = styled.div<{ $gap: number; $grow: boolean; $fill: boolean }>`
  ${stackCss}
  gap: ${({ $gap }) => $gap}px;
  ${({ $grow }) => ($grow ? 'flex: 1 1 auto;' : '')}
  ${({ $fill }) =>
    $fill
      ? css`
          > * {
            flex: 1 1 auto;
            min-height: 0;
            min-width: 0;
          }
        `
      : ''}
`;

export interface StackProps extends Omit<HTMLAttributes<HTMLDivElement>, 'color'> {
  /** Gap between children in px (default 6). */
  gap?: number;
  /** Take the remaining space of the parent (`flex: 1 1 auto`). */
  grow?: boolean;
  /** Stretch direct children to fill the stack. */
  fill?: boolean;
  children?: ReactNode;
}

/** Vertical flex container with zero min-size, so children can shrink. */
export function Stack({ gap = 6, grow = false, fill = false, children, ...rest }: StackProps) {
  return (
    <Root $gap={gap} $grow={grow} $fill={fill} {...rest}>
      {children}
    </Root>
  );
}
