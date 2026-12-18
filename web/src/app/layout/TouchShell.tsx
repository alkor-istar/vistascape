/**
 * The workspace of the touch layouts: the top bar, the centre view (the
 * 3D view or the topo map), the tool rail and the screens, which are the desktop's right column. Phones and portrait tablets
 * stack the view above the screens; landscape phones put them side by side
 * (CSS only, so a rotation never remounts anything); landscape tablets keep a
 * resizable side sheet.
 *
 * The 3D viewport is never re-mounted here: `ViewportSlot` re-parents the one
 * host element, so swapping the view with the map moves the same
 * canvas, exactly as the desktop swap does.
 */
import { Orbit, Plane, Sun as SunIcon, X } from 'lucide-react';
import type { ReactNode } from 'react';
import styled from 'styled-components';

import { TopoMap } from '@/app/layout/TopoMap';
import { ViewportSlot } from '@/app/layout/ViewportHost';
import { useMediaQuery } from '@/app/useMediaQuery';
import { SideSheet, TouchToolbar } from '@/app/ui';
import { MaterialToolbarFrame } from '@/screens/materials/MaterialToolbar';
import { useUiStore, type ViewportTool } from '@/scene/uiState';

const Frame = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
`;

const Row = styled.div`
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
`;

/** The centre view; tool rail and joystick float over it. */
const Main = styled.main`
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
`;

const TOOLS: readonly { id: ViewportTool; label: string; icon: typeof Orbit }[] = [
  { id: 'orbit', label: 'Orbit', icon: Orbit },
  { id: 'fly', label: 'Fly', icon: Plane },
  { id: 'sun', label: 'Sun', icon: SunIcon },
];

/** Left tool rail: the viewport tools, plus Stop while a map tool is armed. */
function ToolRail() {
  const tool = useUiStore((state) => state.viewportTool);
  const setTool = useUiStore((state) => state.setViewportTool);
  const armed = useUiStore(
    (state) => state.placement !== 'none' || state.brush !== 'none' || state.pathTool !== 'none',
  );
  return (
    <TouchToolbar
      ariaLabel="Tools"
      style={{ left: 8, top: 8 }}
      items={[
        ...TOOLS.map((entry) => ({
          id: entry.id,
          label: entry.label,
          icon: <entry.icon size={22} aria-hidden />,
          active: tool === entry.id,
        })),
        ...(armed
          ? [{ id: 'disarm', label: 'Stop the map tool', icon: <X size={22} aria-hidden /> }]
          : []),
      ]}
      onSelect={(id) => {
        if (id === 'disarm') disarmMapTools();
        else setTool(id as ViewportTool);
      }}
    />
  );
}

/** Release every armed map tool (placement, brush, path), like Escape does. */
export function disarmMapTools(): void {
  const ui = useUiStore.getState();
  ui.setPlacement('none');
  ui.setBrush('none');
  ui.setPathTool('none');
}

/** True while a placement, brush or path map tool is armed. */
export function useMapToolArmed(): boolean {
  return useUiStore(
    (state) => state.placement !== 'none' || state.brush !== 'none' || state.pathTool !== 'none',
  );
}

function CentreView({
  swapped,
  onSwap,
  rail,
}: {
  swapped: boolean;
  onSwap: () => void;
  rail: boolean;
}) {
  return (
    <Main data-testid="touch-main">
      {swapped ? (
        <TopoMap onSwap={onSwap} swapped={swapped} />
      ) : (
        <MaterialToolbarFrame>
          <ViewportSlot />
        </MaterialToolbarFrame>
      )}
      {rail ? <ToolRail /> : null}
    </Main>
  );
}

export interface TouchShellProps {
  menuBar: ReactNode;
  swapped: boolean;
  onSwap: () => void;
  /** The screens: the right column's group tabs and accordion sections. */
  screens: ReactNode;
  /** Floating panels (Materials, Looks, Render queue), positioned over the stage. */
  panels: ReactNode;
  statusBar: ReactNode;
}

/** Side by side from this orientation and width; below it the stack is vertical. */
const SIDE_BY_SIDE = '@media (orientation: landscape) and (min-width: 600px)';

/**
 * The stage: the view and the screens. Vertical by default (view 2fr, screens
 * 3fr); the media query turns it into a row. Panels stay inside it so
 * Materials and Looks still cover the stage.
 */
const Stage = styled.div`
  position: relative;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  min-width: 0;

  > main {
    flex: 2 1 0;
  }

  ${SIDE_BY_SIDE} {
    flex-direction: row;

    > main {
      flex: 1 1 0;
    }
  }
`;

/** Holds the one shared right column; it scrolls inside. */
const ScreensPane = styled.div`
  display: flex;
  flex-direction: column;
  flex: 3 1 0;
  min-height: 0;
  min-width: 0;
  overflow: hidden;

  > * {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  ${SIDE_BY_SIDE} {
    flex: none;
    width: 360px;
    max-width: 50%;
  }
`;

/**
 * The view above the screens, shared by phone and portrait tablet. Landscape
 * phones (and tablets that rotate) become view-left, screens-right through CSS
 * alone; the React tree is identical in both orientations.
 */
function VerticalShell({
  menuBar,
  swapped,
  onSwap,
  screens,
  panels,
  testId,
}: Omit<TouchShellProps, 'statusBar'> & { testId: 'phone-shell' | 'tablet-shell' }) {
  return (
    <Frame data-testid={testId}>
      {menuBar}
      <Stage>
        <CentreView swapped={swapped} onSwap={onSwap} rail={false} />
        <ScreensPane data-testid="screens-pane">{screens}</ScreensPane>
        {panels}
      </Stage>
    </Frame>
  );
}

/**
 * Phone: the view and the screens, no status bar (errors and results show as
 * toasts).
 */
export function PhoneShell(props: Omit<TouchShellProps, 'statusBar'>) {
  return <VerticalShell {...props} testId="phone-shell" />;
}

/** Tablet: landscape has a tool rail and a right side sheet; portrait stacks like a phone. */
export function TabletShell({
  menuBar,
  swapped,
  onSwap,
  screens,
  panels,
  statusBar,
}: TouchShellProps) {
  const portrait = useMediaQuery('(orientation: portrait)');
  if (portrait) {
    return (
      <VerticalShell
        menuBar={menuBar}
        swapped={swapped}
        onSwap={onSwap}
        screens={screens}
        panels={panels}
        testId="tablet-shell"
      />
    );
  }
  return (
    <Frame data-testid="tablet-shell">
      {menuBar}
      <Row style={{ position: 'relative' }}>
        <CentreView swapped={swapped} onSwap={onSwap} rail />
        <SideSheet title="Screens">{screens}</SideSheet>
        {panels}
      </Row>
      {statusBar}
    </Frame>
  );
}
