import type { HTMLAttributes, ReactNode } from 'react';
import { Frame } from 'react95';
import styled from 'styled-components';

import { stackCss } from './Stack';

const Shell = styled(Frame)`
  ${stackCss}
  background: ${({ theme }) => theme.app.panelBackground};
`;

const Head = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  border-bottom: 1px solid ${({ theme }) => theme.borderDark};
  flex: none;
`;

const Heading = styled.h2`
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: ${({ theme }) => theme.app.textMuted};
  margin: 0;
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
`;

const Body = styled.div<{ $scroll: boolean }>`
  ${stackCss}
  flex: 1 1 auto;
  padding: 8px;
  overflow: ${({ $scroll }) => ($scroll ? 'auto' : 'hidden')};
  gap: 8px;
`;

export interface PanelProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'children'> {
  title?: string;
  actions?: ReactNode;
  /** Body scrolls when content overflows (default true). */
  scroll?: boolean;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

/** Titled container used by the side columns and standalone screens. */
export function Panel({
  title,
  actions,
  scroll = true,
  className,
  bodyClassName,
  children,
  ...rest
}: PanelProps) {
  return (
    <Shell variant="window" className={className} {...rest}>
      {title || actions ? (
        <Head>
          {title ? <Heading>{title}</Heading> : <span />}
          {actions ? <Actions>{actions}</Actions> : null}
        </Head>
      ) : null}
      <Body $scroll={scroll} className={bodyClassName}>
        {children}
      </Body>
    </Shell>
  );
}
