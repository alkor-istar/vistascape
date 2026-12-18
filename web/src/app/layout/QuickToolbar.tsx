import {
  ArrowLeftRight,
  FilePlus,
  FolderOpen,
  HelpCircle,
  LayoutPanelTop,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Play,
  Redo2,
  Save,
  Search,
  Settings,
  Undo2,
} from 'lucide-react';
import { Toolbar } from 'react95';
import styled from 'styled-components';

import {
  helpToolbarItems,
  openToolbarItems,
  overflowToolbarItems,
  panelsToolbarItems,
  saveToolbarItems,
} from '@/app/commands';
import { fullscreenSupported, useIsFullscreen } from '@/app/fullscreen';
import { ToolbarMenu } from '@/app/layout/ToolbarMenu';
import { useMediaQuery } from '@/app/useMediaQuery';
import { Button, useLayoutModeContext } from '@/app/ui';
import { useSceneStore } from '@/scene/store';

const Bar = styled(Toolbar)<{ $touch: boolean }>`
  gap: 2px;
  flex: 1 1 auto;
  padding: 0;

  /* All ten desktop buttons fit one row of the 360 px sidebar; a narrower
     window wraps them instead of pushing the last ones off screen. */
  ${({ $touch }) =>
    $touch
      ? ''
      : `
    flex-wrap: wrap;

    button {
      width: 32px;
      padding: 0;
    }
  `}
`;

const Spring = styled.span`
  flex: 1 1 0;
`;

export interface QuickToolbarProps {
  onNewScene: () => void;
  onSearch: () => void;
  /** Dispatcher for menu action ids. */
  onAction: (id: string, modifiers?: { shiftKey: boolean }) => void;
  disabledActions?: Readonly<Record<string, string>>;
  /** Start a final render (the desktop sidebar has its own Render button too). */
  onRender?: () => void;
  renderDisabled?: boolean;
  /** Touch layouts: swap the 3D view and the topo map. */
  onSwap?: () => void;
  swapped?: boolean;
}

/** Below this width the tablet bar moves Settings, Help and friends into ⋯. */
const TABLET_FULL_BAR_QUERY = '(min-width: 900px)';

/**
 * New / open / save / undo / redo on the left; help and search on the right.
 * A phone, and a tablet narrower than 900 px, keep only New, Open, Save, Undo,
 * Redo, Render, Search and a ⋯ sheet; a wide tablet shows everything plus
 * fullscreen. Render is an icon, with a label on a wide tablet.
 */
export function QuickToolbar({
  onNewScene,
  onSearch,
  onAction,
  disabledActions,
  onRender,
  renderDisabled,
  onSwap,
  swapped,
}: QuickToolbarProps) {
  const canUndo = useSceneStore((state) => state.past.length > 0);
  const canRedo = useSceneStore((state) => state.future.length > 0);
  const mode = useLayoutModeContext();
  const touch = mode === 'phone' || mode === 'tablet';
  const wideTablet = useMediaQuery(TABLET_FULL_BAR_QUERY);
  const fullBar = mode === 'tablet' && wideTablet;
  const fullscreen = useIsFullscreen();
  const canFullscreen = touch && fullscreenSupported();
  const overflow = touch && !fullBar;
  return (
    <Bar $touch={touch} role="toolbar" aria-label="Quick actions">
      <Button square title="New scene" aria-label="New scene" onClick={onNewScene}>
        <FilePlus size={16} aria-hidden />
      </Button>
      <ToolbarMenu
        icon={<FolderOpen size={16} aria-hidden />}
        label="Open"
        items={openToolbarItems}
        onAction={onAction}
        disabledActions={disabledActions}
      />
      <ToolbarMenu
        icon={<Save size={16} aria-hidden />}
        label="Save and export"
        items={saveToolbarItems}
        onAction={onAction}
        disabledActions={disabledActions}
      />
      <Button
        square
        title="Undo (Ctrl+Z)"
        aria-label="Undo"
        disabled={!canUndo}
        onClick={() => useSceneStore.getState().undo()}
      >
        <Undo2 size={16} aria-hidden />
      </Button>
      <Button
        square
        title="Redo (Ctrl+Shift+Z)"
        aria-label="Redo"
        disabled={!canRedo}
        onClick={() => useSceneStore.getState().redo()}
      >
        <Redo2 size={16} aria-hidden />
      </Button>
      {touch && !fullBar ? null : (
        <ToolbarMenu
          icon={<LayoutPanelTop size={16} aria-hidden />}
          label="Panels"
          items={panelsToolbarItems}
          onAction={onAction}
          disabledActions={disabledActions}
        />
      )}
      {fullBar && onSwap ? (
        <Button
          square
          title="Swap the 3D view and the topographic map"
          aria-label="Swap 3D view and map"
          aria-pressed={swapped}
          onClick={onSwap}
        >
          <ArrowLeftRight size={16} aria-hidden />
        </Button>
      ) : null}
      <Spring />
      {onRender ? (
        <Button
          primary
          title="Render the final image"
          aria-label="Render"
          disabled={renderDisabled}
          onClick={onRender}
        >
          <Play size={16} aria-hidden />
          {fullBar ? ' Render' : null}
        </Button>
      ) : null}
      {overflow ? null : (
        <Button square title="Settings" aria-label="Settings" onClick={() => onAction('settings')}>
          <Settings size={16} aria-hidden />
        </Button>
      )}
      {overflow ? null : (
        <ToolbarMenu
          icon={<HelpCircle size={16} aria-hidden />}
          label="Help"
          items={helpToolbarItems}
          onAction={onAction}
          disabledActions={disabledActions}
        />
      )}
      <Button
        square
        title="Search settings, commands and screens (Ctrl+K)"
        aria-label="Search"
        onClick={onSearch}
      >
        <Search size={16} aria-hidden />
      </Button>
      {fullBar && canFullscreen ? (
        <Button
          square
          title={fullscreen ? 'Leave fullscreen' : 'Fullscreen'}
          aria-label={fullscreen ? 'Leave fullscreen' : 'Fullscreen'}
          aria-pressed={fullscreen}
          onClick={() => onAction('toggle-fullscreen')}
        >
          {fullscreen ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}
        </Button>
      ) : null}
      {overflow ? (
        <ToolbarMenu
          icon={<MoreHorizontal size={16} aria-hidden />}
          label="More"
          items={overflowToolbarItems({
            fullscreen: canFullscreen,
            swap: Boolean(onSwap),
          })}
          onAction={onAction}
          disabledActions={disabledActions}
        />
      ) : null}
    </Bar>
  );
}
