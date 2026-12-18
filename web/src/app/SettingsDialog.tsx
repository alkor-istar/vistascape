/**
 * File ▸ Settings…: the app-level feature switches.
 *
 * A switch here gates UI availability, never scene data. Experimental is the
 * one with an effect today (the OhMyGod landscape tier); Enhanced only shows the
 * per-feature switches, which live in the panel each feature affects.
 */
import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { loadRestorePromptDisabled, setRestorePromptDisabled } from '@/io/autosave';

import { OfflineSettings } from '@/app/OfflineSettings';
import { setFeatureSettings, useFeatureSettings } from '@/app/featureSettings';
import { DEFAULT_TILE_TEMPLATE, TERRAIN_TILES_ATTRIBUTION } from '@/io/onlineTiles';
import { setLayoutOverride, useLayoutOverride, type LayoutOverride } from '@/app/layoutOverride';
import { setTierOverride, useTierOverride } from '@/app/tierSetting';
import type { TierOverride } from '@/render/gpu/tier';
import { themeOptions, type ThemePreference } from '@/app/theme';
import { Button, Dialog, SelectField, TextField, Toggle } from '@/app/ui';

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

const layoutOptions: readonly { label: string; value: LayoutOverride }[] = [
  { label: 'Auto (detect the device)', value: 'auto' },
  { label: 'Desktop', value: 'desktop' },
  { label: 'Tablet (touch)', value: 'tablet' },
  { label: 'Phone (touch)', value: 'phone' },
];

const TIER_OPTIONS: { value: TierOverride; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'mid', label: 'Mid' },
  { value: 'high', label: 'High' },
];

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  themePreference: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
}

export function SettingsDialog({
  open,
  onClose,
  themePreference,
  onThemeChange,
}: SettingsDialogProps) {
  const settings = useFeatureSettings();
  const layoutOverride = useLayoutOverride();
  const tierOverride = useTierOverride();
  const [restorePromptOff, setRestorePromptOff] = useState(false);

  // The "Discard forever" flag lives in IndexedDB; read it whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void loadRestorePromptDisabled().then((off) => {
      if (!cancelled) setRestorePromptOff(off);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <Dialog
      open={open}
      title="Settings"
      onClose={onClose}
      width={440}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div data-testid="settings-dialog">
        <Section aria-label="Appearance">
          <Heading>Appearance</Heading>
          <SelectField<ThemePreference>
            ariaLabel="Theme"
            value={themePreference}
            options={themeOptions}
            onChange={onThemeChange}
            width={200}
          />
        </Section>
        <Section aria-label="Layout">
          <Heading>Layout</Heading>
          <SelectField<LayoutOverride>
            ariaLabel="Layout mode"
            value={layoutOverride}
            options={layoutOptions}
            onChange={setLayoutOverride}
            width={240}
          />
          <Note>
            Auto picks the layout from the pointer and the window size. Choose another one to try
            the touch layouts with a mouse, or to force the desktop layout on a tablet.
          </Note>
        </Section>
        <Section aria-label="Graphics quality">
          <Heading>Graphics quality</Heading>
          <SelectField<TierOverride>
            ariaLabel="Quality tier"
            value={tierOverride}
            options={TIER_OPTIONS}
            onChange={setTierOverride}
            width={200}
          />
          <Note>
            Auto picks the preview and shadow budgets from your device. Lower tiers use less memory
            and battery; the tier never changes a saved scene or a render's composition.
          </Note>
        </Section>
        <Section aria-label="Session restore">
          <Heading>Session restore</Heading>
          <Toggle
            checked={!restorePromptOff}
            onChange={(on) => {
              setRestorePromptOff(!on);
              void setRestorePromptDisabled(!on);
            }}
            label="Offer to restore the last session on startup"
          />
          <Note>
            When off, an autosaved session is not offered on the next visit (the same as choosing
            Discard forever in the restore prompt).
          </Note>
        </Section>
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
            Makes the Enhanced switches available. Nothing changes until you turn on an individual
            feature, and each feature has its own switch in the panel it affects (for example
            volumetric clouds on the Sky screen). A feature's settings appear only while its switch
            is on.
          </Note>
        </Section>
        <Section aria-label="Online elevation tiles">
          <Heading>Online elevation tiles</Heading>
          <Toggle
            checked={settings.onlineDem}
            onChange={(onlineDem) => setFeatureSettings({ onlineDem })}
            label="Allow fetching elevation tiles from the internet"
          />
          <TextField
            ariaLabel="Tile URL template"
            value={settings.demTileTemplate}
            onChange={(demTileTemplate) => setFeatureSettings({ demTileTemplate })}
            placeholder={DEFAULT_TILE_TEMPLATE}
            disabled={!settings.onlineDem}
          />
          <div>
            <Button
              disabled={!settings.onlineDem || settings.demTileTemplate === DEFAULT_TILE_TEMPLATE}
              onClick={() => setFeatureSettings({ demTileTemplate: DEFAULT_TILE_TEMPLATE })}
            >
              Use AWS Terrain Tiles
            </Button>
          </div>
          <Note>
            File ▸ Import ▸ Online Elevation Tiles… downloads Terrarium tiles from this template (
            {'{z}'}, {'{x}'}, {'{y}'}); the default is the public AWS Terrain Tiles dataset. Nothing
            is requested until you run that import. The tile server sees which tiles you ask for (so
            roughly where) and your IP address, and must allow cross-origin requests.{' '}
            {TERRAIN_TILES_ATTRIBUTION}
          </Note>
        </Section>
        <OfflineSettings />
      </div>
    </Dialog>
  );
}
