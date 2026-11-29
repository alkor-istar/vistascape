/**
 * The "Session closed" screen.
 *
 * The renderer's Alt-X (File ▸ Exit) quits the application; a browser tab
 * cannot be closed reliably, so VistaScape closes the *session* instead: the
 * editor is replaced by this screen and the document stays in memory. **Reopen**
 * brings the same editor back without a reload, so the landscape, the camera,
 * the undo history and the unsaved changes are all still there (the startup
 * scene and the restore prompt only run once per page).
 *
 * The session autosave is cleared when the session closes (the safe default),
 * so a later visit does not reopen the abandoned scene unexpectedly.
 */
import { Button } from 'react95';
import styled from 'styled-components';

import { Panel } from '@/app/ui';

const Screen = styled.main`
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: ${({ theme }) => theme.material};
`;

const Card = styled(Panel)`
  max-width: 520px;
`;

const Title = styled.h1`
  margin: 0;
  font-size: 18px;
  font-weight: 700;
`;

const Text = styled.p`
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
`;

const Actions = styled.div`
  display: flex;
  justify-content: flex-end;
  padding-top: 4px;
`;

export interface ClosedScreenProps {
  /** Bring the editor back without reloading the page (a React state flag). */
  onReopen: () => void;
}

export function ClosedScreen({ onReopen }: ClosedScreenProps) {
  return (
    <Screen data-testid="session-closed" role="region" aria-label="Session closed">
      <Card title="VistaScape" scroll={false}>
        <Title>Session closed</Title>
        <Text>
          The landscape is still in memory: <strong>Reopen</strong> returns to the editor as you
          left it — the same camera, terrain and undo history, without a page reload.
        </Text>
        <Text>
          Exiting cleared the session autosave, so a later visit will not reopen this scene
          unexpectedly. Use File ▸ Save Landscape… (or Save and exit) whenever you want to keep it.
        </Text>
        <Actions>
          <Button primary onClick={onReopen}>
            Reopen
          </Button>
        </Actions>
      </Card>
    </Screen>
  );
}
