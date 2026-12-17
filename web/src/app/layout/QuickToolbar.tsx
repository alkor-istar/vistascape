import {
  FilePlus,
  FolderOpen,
  HelpCircle,
  Redo2,
  Save,
  Search,
  Settings,
  Undo2,
} from 'lucide-react';
import { Toolbar } from 'react95';
import styled from 'styled-components';

import { helpToolbarItems, openToolbarItems, saveToolbarItems } from '@/app/commands';
import { ToolbarMenu } from '@/app/layout/ToolbarMenu';
import { Button } from '@/app/ui';
import { useSceneStore } from '@/scene/store';

const Bar = styled(Toolbar)`
  gap: 4px;
  flex: 1 1 auto;
  padding: 0;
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
}

/** New / open / save / undo / redo on the left; help and search on the right. */
export function QuickToolbar({
  onNewScene,
  onSearch,
  onAction,
  disabledActions,
}: QuickToolbarProps) {
  const canUndo = useSceneStore((state) => state.past.length > 0);
  const canRedo = useSceneStore((state) => state.future.length > 0);
  return (
    <Bar role="toolbar" aria-label="Quick actions">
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
      <Spring />
      <Button square title="Settings" aria-label="Settings" onClick={() => onAction('settings')}>
        <Settings size={16} aria-hidden />
      </Button>
      <ToolbarMenu
        icon={<HelpCircle size={16} aria-hidden />}
        label="Help"
        items={helpToolbarItems}
        onAction={onAction}
        disabledActions={disabledActions}
      />
      <Button
        square
        title="Search settings, commands and screens (Ctrl+K)"
        aria-label="Search"
        onClick={onSearch}
      >
        <Search size={16} aria-hidden />
      </Button>
    </Bar>
  );
}
