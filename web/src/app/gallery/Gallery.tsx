import { useState } from 'react';
import { Button } from 'react95';
import styled from 'styled-components';

import {
  ColorSlot,
  DensityProvider,
  Dialog,
  Field,
  Joystick,
  LayoutModeContext,
  MenuSheet,
  NumberField,
  Panel,
  SelectField,
  Sheet,
  SideSheet,
  SliderField,
  Stack,
  Toggle,
  TouchToolbar,
  Vec3Field,
  type SheetSnap,
  type Vec3,
} from '@/app/ui';
import { menuDefinitions } from '@/app/commands';
import type { Density } from '@/app/theme';

const Scroll = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 8px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 8px;
  align-content: start;
`;

const Caption = styled.p`
  margin: 0;
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
`;

const qualityOptions = [
  { label: 'Low', value: 'low' },
  { label: 'Medium', value: 'medium' },
  { label: 'High', value: 'high' },
  { label: 'Ultra', value: 'ultra' },
] as const;

type Quality = (typeof qualityOptions)[number]['value'];

/**
 * Dev-only gallery (`/#/gallery`) for the wrapper components in `app/ui`.
 * Screens may only use these wrappers, so this page is the visual contract
 * (port-plan §6).
 */
export function Gallery() {
  const [haze, setHaze] = useState(35);
  const [elevation, setElevation] = useState(1250.5);
  const [focal, setFocal] = useState(35);
  const [sun, setSun] = useState<Vec3>([0.4, 0.8, -0.45]);
  const [shadows, setShadows] = useState(true);
  const [quality, setQuality] = useState<Quality>('medium');
  const [ground, setGround] = useState('#6d7a5c');
  const [dialogOpen, setDialogOpen] = useState(false);

  return (
    <Scroll data-testid="gallery">
      <Panel title="Field + NumberField">
        <Stack gap={8}>
          <Field label="Haze" help="Atmospheric haze strength (0–100)." htmlFor="g-haze">
            <NumberField
              id="g-haze"
              value={haze}
              onChange={setHaze}
              min={0}
              max={100}
              step={1}
              unit="%"
            />
          </Field>
          <Field label="Elevation" help="Vertical scale in metres." htmlFor="g-elev">
            <NumberField
              id="g-elev"
              value={elevation}
              onChange={setElevation}
              min={0}
              max={9000}
              step={0.5}
              unit="m"
            />
          </Field>
          <Field label="Focal length" inline htmlFor="g-focal">
            <NumberField
              id="g-focal"
              value={focal}
              onChange={setFocal}
              min={8}
              max={300}
              step={1}
              unit="mm"
            />
          </Field>
          <Field label="Compact" inline htmlFor="g-compact">
            <NumberField
              id="g-compact"
              value={haze}
              onChange={setHaze}
              min={0}
              max={100}
              step={1}
              unit="%"
              width={56}
              height={28}
              fontSize={12}
              stepperWidth={22}
              inputPadding={5}
            />
          </Field>
          <Caption>
            NumberField commits on Enter/blur; arrows or the step buttons step, the mouse wheel
            steps while hovering, Shift ×10, Alt ×0.1. Compact uses height 28, font 12, steppers 22,
            text 56.
          </Caption>
        </Stack>
      </Panel>

      <Panel title="SliderField">
        <Stack gap={8}>
          <Field label="Haze" help="Live value while dragging.">
            <SliderField
              value={haze}
              min={0}
              max={100}
              step={1}
              unit="%"
              ariaLabel="Haze"
              onChange={setHaze}
            />
          </Field>
          <Field label="Focal length">
            <SliderField
              value={focal}
              min={8}
              max={300}
              step={1}
              unit="mm"
              ariaLabel="Focal length"
              onChange={setFocal}
            />
          </Field>
        </Stack>
      </Panel>

      <Panel title="Vec3Field">
        <Stack gap={8}>
          <Field label="Light source" help="Direction the sunlight comes from.">
            <Vec3Field
              value={sun}
              onChange={setSun}
              min={-1}
              max={1}
              step={0.01}
              ariaLabel="Light source"
            />
          </Field>
          <Field label="Camera target" help="Target position in world units.">
            <Vec3Field
              value={[0, 120, -400]}
              onChange={() => undefined}
              step={10}
              unit="m"
              ariaLabel="Camera target"
            />
          </Field>
        </Stack>
      </Panel>

      <Panel title="Toggle + SelectField">
        <Stack gap={8}>
          <Toggle checked={shadows} onChange={setShadows} label="Shadows" />
          <Field label="Quality">
            <SelectField
              value={quality}
              options={qualityOptions}
              onChange={setQuality}
              ariaLabel="Quality"
            />
          </Field>
          <Caption>
            Shadows: {shadows ? 'on' : 'off'} · quality: {quality}
          </Caption>
        </Stack>
      </Panel>

      <Panel title="ColorSlot">
        <Stack gap={8}>
          <Field label="Ground" help="Colour-map slot used for the ground zone.">
            <ColorSlot color={ground} onChange={setGround} slot={12} ariaLabel="Ground colour" />
          </Field>
          <ColorSlot color="#3d6b63" onChange={() => undefined} ariaLabel="Water colour" />
        </Stack>
      </Panel>

      <Panel title="Dialog">
        <Stack gap={8}>
          <Button onClick={() => setDialogOpen(true)}>Open dialog…</Button>
          <Caption>Closes on Escape, on the ✕ and on a click outside.</Caption>
        </Stack>
      </Panel>

      <Dialog
        open={dialogOpen}
        title="Ground texture"
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button primary onClick={() => setDialogOpen(false)}>
              OK
            </Button>
          </>
        }
      >
        <Stack gap={8}>
          <Field label="Texture" help="Ground texture map.">
            <SelectField
              value="grass"
              options={[
                { label: 'Grass', value: 'grass' },
                { label: 'Rock', value: 'rock' },
                { label: 'Sand', value: 'sand' },
              ]}
              onChange={() => undefined}
              ariaLabel="Texture"
            />
          </Field>
          <Toggle checked label="Tile the texture" onChange={() => undefined} />
        </Stack>
      </Dialog>

      <DensitySample density="compact" />
      <DensitySample density="touch" />
      <TouchKit />
    </Scroll>
  );
}

/** The same controls at one density, so compact and touch sit side by side. */
function DensitySample({ density }: { density: Density }) {
  const [value, setValue] = useState(42);
  const [slider, setSlider] = useState(30);
  const [on, setOn] = useState(true);
  return (
    <DensityProvider density={density}>
      <Panel title={`Density: ${density}`}>
        <Stack gap={density === 'touch' ? 8 : 6} data-testid={`density-${density}`}>
          <Field label="Amount" help="Long-press (touch) or hover shows this help.">
            <NumberField
              value={value}
              onChange={setValue}
              min={0}
              max={100}
              onApply={() => undefined}
              ariaLabel={`Amount (${density})`}
            />
          </Field>
          <Field label="Strength">
            <SliderField
              value={slider}
              min={0}
              max={100}
              onChange={setSlider}
              ariaLabel={`Strength (${density})`}
            />
          </Field>
          <Toggle checked={on} onChange={setOn} label="Enabled" />
          <div>
            <Button>Apply</Button>{' '}
            <Button square aria-label="Add">
              +
            </Button>
          </div>
        </Stack>
      </Panel>
    </DensityProvider>
  );
}

const Stage = styled.div`
  position: relative;
  min-height: 240px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.app.viewportSurround};
`;

/** Sheet, SideSheet, TouchToolbar, Joystick, MenuSheet and the phone Dialog. */
function TouchKit() {
  const [snap, setSnap] = useState<SheetSnap>('peek');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [phoneDialog, setPhoneDialog] = useState(false);
  const [tool, setTool] = useState('pan');
  const [last, setLast] = useState('');
  const openItems = menuDefinitions.find((menu) => menu.id === 'file')?.items ?? [];

  return (
    <DensityProvider density="touch">
      <Panel title="TouchToolbar + Joystick">
        <Stack gap={8}>
          <Stage>
            <TouchToolbar
              ariaLabel="Map tools"
              style={{ top: 8, left: 8 }}
              items={[
                { id: 'pan', label: 'Pan', icon: '✋', active: tool === 'pan' },
                { id: 'brush', label: 'Brush', icon: '🖌', active: tool === 'brush' },
                { id: 'delete', label: 'Delete', icon: '🗑', disabled: true },
              ]}
              onSelect={setTool}
            />
            <div style={{ position: 'absolute', bottom: 8, right: 8 }}>
              <Joystick knob={{ x: 24, y: -16 }} />
            </div>
          </Stage>
          <Caption>tool {tool}</Caption>
        </Stack>
      </Panel>

      <Panel title="Sheet + MenuSheet + SideSheet">
        <Stack gap={8}>
          <Button onClick={() => setSheetOpen((open) => !open)}>Toggle bottom sheet</Button>
          <Button onClick={() => setMenuOpen(true)}>Open menu sheet</Button>
          <Button onClick={() => setPhoneDialog(true)}>Open phone dialog</Button>
          <Caption>Menu action: {last || 'none'}</Caption>
          <Stage style={{ display: 'flex', justifyContent: 'flex-end', height: 240 }}>
            <SideSheet title="Creation">
              <Caption>Resize from the left edge (320-420 px).</Caption>
            </SideSheet>
          </Stage>
        </Stack>
      </Panel>

      <Sheet
        open={sheetOpen}
        snap={snap}
        onSnapChange={setSnap}
        onClose={() => setSheetOpen(false)}
        title="Camera"
      >
        <Stack gap={8}>
          <Caption>Drag the handle to peek, half or full height.</Caption>
          <Field label="Focal length">
            <NumberField value={35} onChange={() => undefined} min={10} max={200} />
          </Field>
        </Stack>
      </Sheet>

      <MenuSheet
        open={menuOpen}
        title="File"
        items={openItems}
        onAction={setLast}
        onClose={() => setMenuOpen(false)}
      />

      <LayoutModeContext.Provider value="phone">
        <Dialog open={phoneDialog} title="Phone dialog" onClose={() => setPhoneDialog(false)}>
          <Caption>A full-screen sheet in phone mode.</Caption>
        </Dialog>
      </LayoutModeContext.Provider>
    </DensityProvider>
  );
}
