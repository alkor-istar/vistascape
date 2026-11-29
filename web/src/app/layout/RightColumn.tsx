import { Tabs, Tab, TabBody } from 'react95';
import styled from 'styled-components';

import { Stack, stackCss } from '@/app/ui';
import { screenDefinitions, screenGroups, type ScreenGroup, type ScreenId } from '@/screens';

const GroupTabs = styled(Tabs)`
  flex: none;
`;

const ScreenTabs = styled(Tabs)`
  flex: none;
`;

const Body = styled(TabBody)`
  ${stackCss}
  flex: 1 1 auto;
`;

const Empty = styled.p`
  margin: 0;
  padding: 12px;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface RightColumnProps {
  group: ScreenGroup;
  screenId: ScreenId;
  onGroupChange: (groupId: string) => void;
  onScreenChange: (screenId: ScreenId) => void;
}

/**
 * Right column: the renderer's 18 Select-panel screens, grouped into three tab
 * families (port-plan §6).
 */
export function RightColumn({ group, screenId, onGroupChange, onScreenChange }: RightColumnProps) {
  const Active = screenDefinitions[screenId]?.component;

  return (
    <Stack gap={4} data-testid="right-column" data-panel-focus="screens" tabIndex={-1}>
      <GroupTabs value={group.id} onChange={(value) => onGroupChange(String(value))}>
        {screenGroups.map((entry) => (
          <Tab key={entry.id} value={entry.id}>
            {entry.label}
          </Tab>
        ))}
      </GroupTabs>

      <ScreenTabs value={screenId} onChange={(value) => onScreenChange(value as ScreenId)}>
        {group.screens.map((id) => (
          <Tab key={id} value={id}>
            {screenDefinitions[id].label}
          </Tab>
        ))}
      </ScreenTabs>

      <Body>{Active ? <Active /> : <Empty>No screen selected.</Empty>}</Body>
    </Stack>
  );
}
