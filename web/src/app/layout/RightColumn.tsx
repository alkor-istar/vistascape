import { useCallback, useEffect, useState } from 'react';
import { Tab, TabBody, Tabs } from 'react95';
import styled from 'styled-components';

import { ScreenHelp } from '@/app/ScreenHelp';
import { Accordion, Stack, stackCss } from '@/app/ui';
import { screenDefinitions, screenGroups, type ScreenGroup, type ScreenId } from '@/screens';

const GroupTabs = styled(Tabs)`
  flex: none;
`;

/**
 * The page under the group tabs. `TabBody` supplies the frame that the selected
 * tab visually opens into; each screen inside is an accordion section stacked
 * top to bottom, so the whole group is one scrolling page instead of a row of
 * sub-tabs.
 */
const Scroller = styled(TabBody)`
  ${stackCss}
  flex: 1 1 auto;
  height: auto;
  gap: 0;
  padding: 4px 0 0;
  overflow: hidden;
`;

/**
 * The actual scrolling viewport. The pad above stays on the non-scrolling
 * frame, so switching tabs (which scrolls the active section into view) cannot
 * pull the first accordion button up against the tab strip.
 */
const ScrollArea = styled.div`
  ${stackCss}
  flex: 1 1 auto;
  min-height: 0;
  gap: 0;
  overflow-x: hidden;
  overflow-y: auto;
`;

const Empty = styled.p`
  margin: 0;
  padding: 12px;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface RightColumnProps {
  group: ScreenGroup;
  activeScreenId: ScreenId;
  onGroupChange: (groupId: string) => void;
  onScreenChange: (screenId: ScreenId) => void;
}

interface SectionsState {
  /** Sections the user has closed; each group's first section starts open. */
  collapsed: ReadonlySet<ScreenId>;
  /** The active section the state was last reconciled with. */
  active: ScreenId;
}

/** Every group starts with only its first section expanded. */
const INITIAL_COLLAPSED: ReadonlySet<ScreenId> = new Set(
  screenGroups.flatMap((entry) => entry.screens.slice(1)),
);

/**
 * Right column: the renderer's 18 Select-panel screens, grouped into three
 * page tabs (port-plan §6). Within a page every screen is an accordion section;
 * the group's first section starts open and the rest start collapsed, so the
 * page does not open as a long wall of controls.
 */
export function RightColumn({
  group,
  activeScreenId,
  onGroupChange,
  onScreenChange,
}: RightColumnProps) {
  // Only each group's first section starts open; the user expands the rest.
  const [sections, setSections] = useState<SectionsState>(() => ({
    collapsed: INITIAL_COLLAPSED,
    active: activeScreenId,
  }));

  // Window ▸ Next / Previous and cross-screen links move the active section.
  // Revealing a collapsed one is derived state, so it is adjusted during
  // render (React's prop-change pattern) rather than in a setState effect.
  if (sections.active !== activeScreenId) {
    const collapsed = new Set(sections.collapsed);
    collapsed.delete(activeScreenId);
    setSections({ collapsed, active: activeScreenId });
  }

  const setOpen = useCallback(
    (id: ScreenId, open: boolean) => {
      setSections((current) => {
        const collapsed = new Set(current.collapsed);
        if (open) collapsed.delete(id);
        else collapsed.add(id);
        return { collapsed, active: open ? id : current.active };
      });
      // Interacting with a section makes it the current one. Collapsing one
      // keeps the current target as it is, so it cannot immediately reopen.
      if (open) onScreenChange(id);
    },
    [onScreenChange],
  );

  // Bring the active section into view after a page switch or a Window command.
  useEffect(() => {
    const section = globalThis.document.getElementById(`screen-section-${activeScreenId}`);
    section?.scrollIntoView?.({ block: 'nearest' });
  }, [activeScreenId, group.id]);

  return (
    <Stack gap={0} data-testid="right-column" data-panel-focus="screens" tabIndex={-1}>
      <GroupTabs value={group.id} onChange={(value) => onGroupChange(String(value))}>
        {screenGroups.map((entry) => (
          <Tab key={entry.id} value={entry.id}>
            {entry.label}
          </Tab>
        ))}
      </GroupTabs>

      <Scroller data-testid="screen-sections">
        <ScrollArea>
          {group.screens.length === 0 ? (
            <Empty>No screens in this group.</Empty>
          ) : (
            group.screens.map((id) => {
              const definition = screenDefinitions[id];
              const Screen = definition.component;
              return (
                <Accordion
                  key={id}
                  id={`screen-section-${id}`}
                  title={definition.label}
                  open={!sections.collapsed.has(id)}
                  active={id === activeScreenId}
                  flush
                  data-screen-id={id}
                  actions={<ScreenHelp definition={definition} />}
                  onOpenChange={(open) => setOpen(id, open)}
                >
                  <Screen />
                </Accordion>
              );
            })
          )}
        </ScrollArea>
      </Scroller>
    </Stack>
  );
}
