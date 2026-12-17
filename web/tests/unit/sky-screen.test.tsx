/**
 * Sky screen (M5 step 7) against docs/user-guide.md/sky.md: the sky/horizon/haze
 * controls, the sun and moon discs, the cloud layer with its pattern sources,
 * and the two dialogs (Sky attributes, Sky colour).
 *
 * The moon direction maths is pure (`screens/sky/moon.ts`), so those cases
 * need no store; the screen cases drive the real screen against the app store,
 * which is reset after each test the way the other screen tests do.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { SkyScreen, STARS_MOON_SKY_HAZE, setStarsMoon } from '@/screens/SkyScreen';
import { SKY_COLOUR_SLOTS, SKY_GRADIENT_PRESETS } from '@/screens/sky/colours';
import { MOON_DISTANCE, moonAngles, moonDistance, moonPosition } from '@/screens/sky/moon';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  vi.unstubAllGlobals();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  useUiStore.getState().setStarsMoonSkyHaze(null);
  useUiStore.setState({ cloudSeed: null });
});

/** The Field wrapper whose label is `label` (the panel heading is not one). */
function fieldOf(label: string): HTMLElement {
  const found = screen
    .getAllByText(label)
    .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
    .find((element) => element !== null);
  if (!found) throw new Error(`no field labelled ${label}`);
  return found;
}

const settings = () => useSceneStore.getState().document.settings;
const slots = () => useSceneStore.getState().document.colours.slots;

describe('moon direction (parameters.md §Sun and moon)', () => {
  it('reads the startup moon_pos back as azimuth 90, declination 45', () => {
    expect(moonAngles(settings().moon_pos)).toEqual({ declination: 45, azimuth: 90 });
  });

  it('stores the vector the renderer saves for a direction', () => {
    const [x, y, z] = moonPosition(45, 90);
    // The startup vector is 2.687e8 at 45°, i.e. 3.8e8 · cos 45.
    expect(Math.abs(x + 2.687e8)).toBeLessThan(1000);
    expect(y).toBeCloseTo(0, 3);
    expect(Math.abs(z - 2.687e8)).toBeLessThan(1000);
    expect(moonDistance([x, y, z])).toBeCloseTo(MOON_DISTANCE, 0);
  });

  it('round-trips integer directions', () => {
    for (const [declination, azimuth] of [
      [90, 0],
      [45, 0],
      [30, 135],
      [60, -45],
      [0, 180],
    ] as const) {
      expect(moonAngles(moonPosition(declination, azimuth))).toEqual({ declination, azimuth });
    }
  });

  it('keeps a scene moon at another distance', () => {
    const close = moonPosition(10, 20, 1e6);
    expect(moonDistance(close)).toBeCloseTo(1e6, 0);
    expect(moonAngles(close)).toEqual({ declination: 10, azimuth: 20 });
  });
});

describe('Sky screen', () => {
  it('renders the sky, sun/moon and cloud groups', () => {
    renderWithTheme(<SkyScreen />);
    expect(screen.getByText('Sky and haze')).toBeInTheDocument();
    expect(screen.getByText('Sun and moon')).toBeInTheDocument();
    expect(fieldOf('Clouds')).toBeInTheDocument();
    expect(screen.getByLabelText('Haze density')).toBeInTheDocument();
    expect(screen.getByLabelText('Sun direction')).toBeInTheDocument();
    expect(screen.getByLabelText('Moon position')).toBeInTheDocument();
    expect(screen.getByTestId('moon-position')).toHaveTextContent('-2.687e+8');
  });

  it('toggles the sky and the horizon', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(within(fieldOf('Sky')).getByRole('checkbox'));
    expect(settings().sky).toBe(0);
    await user.click(within(fieldOf('Horizon')).getByRole('checkbox'));
    expect(settings().horizon).toBe(0);
  });

  it('turns the physical sky on and edits its atmosphere in one undo entry each', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    // Enhanced off: no switch at all. Enhanced on: its own switch, off by default.
    expect(screen.queryByRole('checkbox', { name: 'Physical sky (Enhanced)' })).toBeNull();
    act(() => setFeatureSettings({ enhanced: true }));
    expect(screen.queryByRole('checkbox', { name: 'Physical sky' })).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: 'Physical sky (Enhanced)' }));
    expect(screen.queryByLabelText('Atmosphere aerosols')).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: 'Physical sky' }));
    expect(settings().sky_model).toBe(1);
    const aerosols = screen.getByLabelText('Atmosphere aerosols');
    fireEvent.change(aerosols, { target: { value: '3' } });
    fireEvent.blur(aerosols);
    await waitFor(() => expect(settings().atmosphere[1]).toBe(3));
    expect(settings().atmosphere).toEqual([1, 3, 0.8, 1, 0.3]);
    useSceneStore.getState().undo();
    expect(settings().atmosphere[1]).toBe(1);
    expect(settings().sky_model).toBe(1);
  });

  it('edits the haze density and turns a negative value positive', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const haze = screen.getByLabelText('Haze density');
    await user.clear(haze);
    await user.type(haze, '250{Enter}');
    expect(settings().haze).toBe(250);

    await user.clear(haze);
    await user.type(haze, '-50{Enter}');
    expect(settings().haze).toBe(50);
  });

  it('keeps a scene haze above the slider ceiling untouched', () => {
    const document = createDefaultDocument();
    document.settings.haze = 2300;
    useSceneStore.getState().replaceDocument(document);
    renderWithTheme(<SkyScreen />);
    expect(screen.getByLabelText('Haze density')).toHaveValue(2300);
    expect(settings().haze).toBe(2300);
  });

  it('writes both stars_moon fields together', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(within(fieldOf('Stars and moon')).getByRole('checkbox'));
    expect(settings().stars_moon).toEqual([1, 1]);
    await user.click(within(fieldOf('Stars and moon')).getByRole('checkbox'));
    expect(settings().stars_moon).toEqual([0, 0]);
  });

  it('edits the sun and moon sizes and rotations', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);

    const sunSize = screen.getByLabelText('Sun size');
    await user.clear(sunSize);
    await user.type(sunSize, '25{Enter}');
    expect(settings().sun_size).toBe(25);

    const moonSize = screen.getByLabelText('Moon size');
    await user.clear(moonSize);
    await user.type(moonSize, '7{Enter}');
    expect(settings().moon_size).toBe(7);

    const sunRotation = within(fieldOf('Sun rotation')).getAllByRole('spinbutton');
    await user.clear(sunRotation[2]!);
    await user.type(sunRotation[2]!, '28{Enter}');
    expect(settings().sun_rotation).toEqual([0, 0, 28]);

    const moonRotation = within(fieldOf('Moon rotation')).getAllByRole('spinbutton');
    await user.clear(moonRotation[2]!);
    await user.type(moonRotation[2]!, '31{Enter}');
    expect(settings().moon_rotation).toEqual([0, 0, 31]);
  });

  it('clamps the sun size to 0–99', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const sunSize = screen.getByLabelText('Sun size');
    await user.clear(sunSize);
    await user.type(sunSize, '140{Enter}');
    expect(settings().sun_size).toBe(99);
  });

  it('edits the cloud fields', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(within(fieldOf('Clouds')).getByRole('checkbox'));
    expect(settings().clouds).toBe(1);

    const coverage = screen.getByLabelText('Coverage');
    await user.clear(coverage);
    await user.type(coverage, '60{Enter}');
    expect(settings().cloud_coverage).toBe(60);

    const sharpness = screen.getByLabelText('Edge sharpness');
    await user.clear(sharpness);
    await user.type(sharpness, '10{Enter}');
    expect(settings().cloud_sharpness).toBe(10);

    const altitude = screen.getByLabelText('Cloud altitude');
    await user.clear(altitude);
    await user.type(altitude, '44000{Enter}');
    expect(settings().cloud_altitude).toBe(44000);

    const brightness = screen.getByLabelText('Edge brightness');
    await user.clear(brightness);
    await user.type(brightness, '80{Enter}');
    expect(settings().cloud_edge_brightness).toBe(80);

    await user.click(screen.getByRole('button', { name: 'L' }));
    expect(settings().cloud_size).toBe(4);
  });

  it('clamps cloud coverage and sharpness to 0–100', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const coverage = screen.getByLabelText('Coverage');
    await user.clear(coverage);
    await user.type(coverage, '140{Enter}');
    expect(settings().cloud_coverage).toBe(100);
    const sharpness = screen.getByLabelText('Edge sharpness');
    await user.clear(sharpness);
    await user.type(sharpness, '-20{Enter}');
    expect(settings().cloud_sharpness).toBe(0);
  });

  it('edits the cloud fractal detail depth (CloudTextureOn/Off)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const detail = screen.getByLabelText('Cloud fractal detail');
    await user.clear(detail);
    await user.type(detail, '10{Enter}');
    expect(settings().cloud_detail).toEqual([10, 11]);
    await user.clear(detail);
    await user.type(detail, '0{Enter}');
    expect(settings().cloud_detail).toEqual([0, 11]);
  });

  it('keeps a loaded custom detail threshold when the depth changes', async () => {
    useSceneStore.getState().update((draft) => {
      draft.settings.cloud_detail = [0, 25];
    });
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const detail = screen.getByLabelText('Cloud fractal detail');
    await user.clear(detail);
    await user.type(detail, '8{Enter}');
    expect(settings().cloud_detail).toEqual([8, 25]);
  });

  it('has no separate Generate button', () => {
    renderWithTheme(<SkyScreen />);
    expect(screen.queryByRole('button', { name: 'Generate' })).not.toBeInTheDocument();
  });

  it('edits and randomises the cloud generation seed', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    const seed = screen.getByLabelText('Cloud seed');
    await user.clear(seed);
    await user.type(seed, '42{Enter}');
    expect(useUiStore.getState().cloudSeed).toBe(42);

    await user.click(screen.getByRole('button', { name: 'Randomize' }));
    expect(useUiStore.getState().cloudSeed).not.toBe(42);
  });

  it('writes the cloud colour slot', () => {
    renderWithTheme(<SkyScreen />);
    fireEvent.change(screen.getByLabelText('Cloud colour'), { target: { value: '#123456' } });
    expect(slots()[SKY_COLOUR_SLOTS.clouds]?.rgb).toEqual([0x12, 0x34, 0x56]);
  });
});

describe('Stars and moon sky-haze swap (A4)', () => {
  /** The sky-haze slot's RGB as the document holds it. */
  const skyHaze = (): readonly number[] | undefined => slots()[SKY_COLOUR_SLOTS.skyHaze]?.rgb;
  const remembered = () => useUiStore.getState().starsMoonSkyHaze;

  /** The colour the swap should save: a known non-default sky-haze colour. */
  function setSkyHaze(rgb: [number, number, number]): void {
    useSceneStore.getState().update((draft) => {
      const entry = draft.colours.slots[SKY_COLOUR_SLOTS.skyHaze];
      if (entry) entry.rgb = rgb;
    });
  }

  const toggleStars = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
    await user.click(within(fieldOf('Stars and moon')).getByRole('checkbox'));
  };

  it('saves the current sky-haze colour and writes (16,16,24) when turned on', async () => {
    const user = userEvent.setup();
    setSkyHaze([210, 120, 80]);
    renderWithTheme(<SkyScreen />);

    await toggleStars(user);

    expect(settings().stars_moon).toEqual([1, 1]);
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
    expect(remembered()).toEqual([210, 120, 80]);
  });

  it('restores the saved colour when turned off, and remembers it for the next round trip', async () => {
    const user = userEvent.setup();
    setSkyHaze([210, 120, 80]);
    renderWithTheme(<SkyScreen />);

    await toggleStars(user); // on: 210,120,80 -> 16,16,24
    await toggleStars(user); // off: back to 210,120,80
    expect(skyHaze()).toEqual([210, 120, 80]);
    expect(settings().stars_moon).toEqual([0, 0]);

    // The second round trip remembers the restored value, not the swapped one,
    // and restores it again.
    await toggleStars(user);
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
    expect(remembered()).toEqual([210, 120, 80]);
    await toggleStars(user);
    expect(skyHaze()).toEqual([210, 120, 80]);
  });

  it('keeps the first remembered colour through a redundant On', () => {
    setSkyHaze([40, 60, 80]);
    setStarsMoon(true);
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
    expect(remembered()).toEqual([40, 60, 80]);

    // A second On (no state change) must not save the substituted colour.
    setStarsMoon(true);
    expect(remembered()).toEqual([40, 60, 80]);
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
  });

  it('undoes the fields and the colour in one step', async () => {
    const user = userEvent.setup();
    setSkyHaze([40, 60, 80]);
    renderWithTheme(<SkyScreen />);

    await toggleStars(user);
    expect(useSceneStore.getState().past.length).toBe(2); // the setup edit + the swap

    useSceneStore.getState().undo();
    expect(settings().stars_moon).toEqual([0, 0]);
    expect(skyHaze()).toEqual([40, 60, 80]);
  });

  it('leaves the stored colour alone when nothing was remembered (a reload with stars on)', async () => {
    const user = userEvent.setup();
    const document = createDefaultDocument();
    document.settings.stars_moon = [1, 1];
    const slot = document.colours.slots[SKY_COLOUR_SLOTS.skyHaze];
    if (slot) slot.rgb = [...STARS_MOON_SKY_HAZE];
    useSceneStore.getState().replaceDocument(document);
    useUiStore.getState().setStarsMoonSkyHaze(null);
    renderWithTheme(<SkyScreen />);

    await toggleStars(user); // off
    expect(settings().stars_moon).toEqual([0, 0]);
    // Documented fallback: no invented colour, and every channel stays finite.
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
    expect(skyHaze()?.every((channel) => Number.isFinite(channel))).toBe(true);

    // Turning on again now remembers the stored colour and restores it later.
    await toggleStars(user);
    expect(remembered()).toEqual([...STARS_MOON_SKY_HAZE]);
    await toggleStars(user);
    expect(skyHaze()).toEqual([...STARS_MOON_SKY_HAZE]);
  });
});

describe('Sky screen cloud patterns', () => {
  it('lists the generated pattern and the loaded (custom) entry', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(screen.getByLabelText('Cloud pattern'));
    expect(screen.getByRole('option', { name: 'Generated (startup pattern)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Loaded pattern' })).toBeInTheDocument();
  });

  it('switching back to Generated clears the scene’s pattern blob', async () => {
    const document = createDefaultDocument();
    document.cloudPatternBlobId = 'loaded-pattern';
    useSceneStore.getState().replaceDocument(document);
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(screen.getByLabelText('Cloud pattern'));
    await user.click(screen.getByRole('option', { name: 'Generated (startup pattern)' }));
    expect(useSceneStore.getState().document.cloudPatternBlobId).toBeNull();
  });

  it('reports a failure when the kernel cannot generate a pattern', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(screen.getByRole('button', { name: 'Randomize' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(useSceneStore.getState().document.cloudPatternBlobId).toBeNull();
  });
});

describe('Sky dialogs', () => {
  it('opens Sky attributes and writes the dome colours', () => {
    renderWithTheme(<SkyScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'Sky attributes…' }));
    expect(screen.getByRole('dialog', { name: 'Sky attributes' })).toBeInTheDocument();
    expect(screen.getByTestId('sky-gradient')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Sky colour'), { target: { value: '#123456' } });
    expect(slots()[SKY_COLOUR_SLOTS.sky]?.rgb).toEqual([0x12, 0x34, 0x56]);

    fireEvent.change(screen.getByLabelText('Horizon colour'), { target: { value: '#abcdef' } });
    expect(slots()[SKY_COLOUR_SLOTS.horizon]?.rgb).toEqual([0xab, 0xcd, 0xef]);
  });

  it('applies a gradient preset to the five sky slots as one undo step', () => {
    renderWithTheme(<SkyScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'Sky attributes…' }));
    const night = SKY_GRADIENT_PRESETS.find((preset) => preset.id === 'night');
    if (!night) throw new Error('night preset missing');
    fireEvent.click(screen.getByRole('button', { name: 'Night' }));

    expect(slots()[SKY_COLOUR_SLOTS.sky]?.rgb).toEqual([...night.sky]);
    expect(slots()[SKY_COLOUR_SLOTS.skyHaze]?.rgb).toEqual([...night.skyHaze]);
    expect(slots()[SKY_COLOUR_SLOTS.haze]?.rgb).toEqual([...night.haze]);
    expect(slots()[SKY_COLOUR_SLOTS.horizon]?.rgb).toEqual([...night.horizon]);
    expect(slots()[SKY_COLOUR_SLOTS.clouds]?.rgb).toEqual([...night.clouds]);
    expect(useSceneStore.getState().past).toHaveLength(1);
  });

  it('opens the shared colour editor on the sky page', async () => {
    renderWithTheme(
      <>
        <SkyScreen />
        <MaterialsPanel />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sky colour…' }));
    const dialog = screen.getByRole('dialog', { name: 'Materials' });
    expect(await within(dialog).findByRole('option', { name: /^sky \(#/ })).toBeInTheDocument();
  });

  it('hands the attributes dialog over to the colour editor', () => {
    renderWithTheme(
      <>
        <SkyScreen />
        <MaterialsPanel />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sky attributes…' }));
    fireEvent.click(screen.getByRole('button', { name: 'All sky colours…' }));
    expect(screen.queryByRole('dialog', { name: 'Sky attributes' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Materials' })).toBeInTheDocument();
  });
});

describe('Sky screen Enhanced switches', () => {
  it('hides volumetric cloud settings until their own switch is on', async () => {
    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    expect(screen.queryByRole('checkbox', { name: 'Volumetric clouds (Enhanced)' })).toBeNull();
    expect(screen.queryByLabelText('Cloud thickness')).toBeNull();

    // Enhanced on, feature off (the default): only the switch shows.
    act(() => setFeatureSettings({ enhanced: true }));
    const clouds = screen.getByRole('checkbox', { name: 'Volumetric clouds (Enhanced)' });
    expect(clouds).not.toBeChecked();
    expect(screen.queryByLabelText('Cloud thickness')).toBeNull();
    expect(screen.queryByLabelText('Cloud density')).toBeNull();

    await user.click(clouds);
    expect(screen.getByLabelText('Cloud thickness')).toBeInTheDocument();
    expect(screen.getByLabelText('Cloud density')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Volumetric clouds (Enhanced)' }));
    expect(screen.queryByLabelText('Cloud thickness')).toBeNull();
  });
});
