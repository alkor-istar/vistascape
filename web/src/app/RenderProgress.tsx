/**
 * The final-render progress dialog: a bar and a Cancel button.
 *
 * The renderer yields between tiles, so this dialog paints and its Cancel
 * button (like Esc and a right click on the viewport) stops the render.
 */
import { ProgressBar } from 'react95';
import styled from 'styled-components';

import { KeepOpenNote } from '@/app/KeepOpenNote';
import { Button, Dialog } from '@/app/ui';

const Row = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 260px;
`;

const Label = styled.p`
  margin: 0;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface RenderProgressDialogProps {
  open: boolean;
  /** 0–100. */
  progress: number;
  onCancel: () => void;
}

export function RenderProgressDialog({ open, progress, onCancel }: RenderProgressDialogProps) {
  return (
    <Dialog
      open={open}
      title="Rendering"
      // A click outside must not silently drop the render: the only exits are
      // Cancel, Esc and a right click on the viewport.
      onClose={onCancel}
      footer={
        <Button onClick={onCancel} data-testid="render-cancel">
          Cancel
        </Button>
      }
    >
      <Row>
        <Label>Rendering the final image…</Label>
        <ProgressBar value={progress} hideValue aria-label="Render progress" />
        <Label>{Math.round(progress)} %</Label>
        <KeepOpenNote />
      </Row>
    </Dialog>
  );
}
