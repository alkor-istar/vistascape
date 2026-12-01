/**
 * File ▸ Settings…: the app-level feature switches.
 *
 * A switch here gates UI availability, never scene data. Experimental is the
 * one with an effect today (the OhMyGod landscape tier); Enhanced is reserved
 * for the Enhanced feature set and intentionally has no visible effect yet.
 */
import styled from 'styled-components';

import { setFeatureSettings, useFeatureSettings } from '@/app/featureSettings';
import { Button, Dialog, Toggle } from '@/app/ui';

const Section = styled.section`
  display: grid;
  gap: 4px;
  margin-bottom: 14px;

  &:last-child {
    margin-bottom: 0;
  }
`;

const Heading = styled.h3`
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Note = styled.p`
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
`;

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
}

export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
  const settings = useFeatureSettings();

  return (
    <Dialog
      open={open}
      title="Settings"
      onClose={onClose}
      width={440}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div data-testid="settings-dialog">
        <Section aria-label="Experimental features">
          <Heading>Experimental</Heading>
          <Toggle
            checked={settings.experimental}
            onChange={(experimental) => setFeatureSettings({ experimental })}
            label="Enable experimental features"
          />
          <Note>
            Shows unfinished options that can be slow or use a lot of memory. Today this adds the
            OhMyGod 4098² landscape size on the Creation screen.
          </Note>
        </Section>
        <Section aria-label="Enhanced features">
          <Heading>Enhanced</Heading>
          <Toggle
            checked={settings.enhanced}
            onChange={(enhanced) => setFeatureSettings({ enhanced })}
            label="Enable enhanced features"
          />
          <Note>
            Unlocks the Enhanced feature set (tone mapping, continuous LOD, shadows and more). The
            smooth shading toggle on the Shading screen's 3D surface detail group appears only while
            this is on.
          </Note>
        </Section>
      </div>
    </Dialog>
  );
}
