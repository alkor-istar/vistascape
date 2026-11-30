/**
 * Per-screen help: the small `?` button in a screen's accordion header and the
 * dialog it opens. The copy comes from the screen registry, and the link points
 * at the matching local section of `docs/user-guide.md`.
 */
import { useState } from 'react';
import styled from 'styled-components';

import { Button, Dialog } from '@/app/ui';
import { screenGuideHref, type ScreenDefinition } from '@/screens';

const Body = styled.div`
  display: grid;
  gap: 10px;
  font-size: 12px;
  line-height: 1.5;
`;

const Description = styled.p`
  margin: 0;
`;

const Guide = styled.a`
  color: ${({ theme }) => theme.app.accent};
  text-underline-offset: 2px;

  &:focus-visible {
    outline: 1px dotted ${({ theme }) => theme.borderDarkest};
    outline-offset: 2px;
  }
`;

const GuideNote = styled.p`
  margin: 0;
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface ScreenHelpProps {
  definition: ScreenDefinition;
}

/**
 * A compact help button for one screen. It sits outside the accordion toggle
 * (in the header's `actions` slot), so asking for help never expands or
 * collapses the section. The dialog is modal and closes on Escape like every
 * other `Dialog`.
 */
export function ScreenHelp({ definition }: ScreenHelpProps) {
  const [open, setOpen] = useState(false);
  const title = `${definition.label} help`;
  return (
    <>
      <Button
        type="button"
        size="sm"
        square
        aria-label={`Help for ${definition.label}`}
        aria-haspopup="dialog"
        title={`About the ${definition.label} screen`}
        onClick={() => setOpen(true)}
      >
        ?
      </Button>
      <Dialog
        open={open}
        title={title}
        onClose={() => setOpen(false)}
        width={420}
        footer={<Button onClick={() => setOpen(false)}>Close</Button>}
      >
        <Body data-testid={`screen-help-${definition.id}`}>
          <Description>{definition.description}</Description>
          <div>
            <Guide
              href={screenGuideHref(definition.id)}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open the user guide: ${definition.label}`}
            >
              User guide: {definition.label}
            </Guide>
            <GuideNote>
              Opens the local guide (docs/user-guide.md) at this screen’s section.
            </GuideNote>
          </div>
        </Body>
      </Dialog>
    </>
  );
}
