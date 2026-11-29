import type { ReactNode } from 'react';
import styled from 'styled-components';

import { Panel } from '@/app/ui';

const Note = styled.p`
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Badge = styled.span`
  display: inline-block;
  margin-bottom: 6px;
  padding: 1px 6px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
`;

export interface ScreenPlaceholderProps {
  title: string;
  /** Milestone that fills this screen in. */
  milestone: string;
  summary: string;
  children?: ReactNode;
}

/**
 * A screen with no panel of its own: the title, a status badge and a summary
 * of where the renderer's feature went (port-plan §6).
 */
export function ScreenPlaceholder({ title, milestone, summary, children }: ScreenPlaceholderProps) {
  return (
    <Panel title={title} actions={<Badge>{milestone}</Badge>}>
      <Note>{summary}</Note>
      {children}
    </Panel>
  );
}
