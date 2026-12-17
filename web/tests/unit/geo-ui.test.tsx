/**
 * U9 UI: the opt-in online tile setting, the import summary dialog and the
 * status-bar location readout.
 */
import { act, cleanup, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HeightImportDialog } from '@/app/HeightImportDialog';
import { OnlineTilesDialog } from '@/app/OnlineTilesDialog';
import { SettingsDialog } from '@/app/SettingsDialog';
import {
  DEFAULT_FEATURE_SETTINGS,
  getFeatureSettings,
  setFeatureSettings,
} from '@/app/featureSettings';
import { StatusBar } from '@/app/layout/StatusBar';
import { summariseHeight, type ParsedHeight } from '@/io/heightImport';
import { DEFAULT_TILE_TEMPLATE } from '@/io/onlineTiles';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

const STORAGE_KEY = 'vistascape.feature-settings';

afterEach(() => {
  cleanup();
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  globalThis.localStorage?.removeItem(STORAGE_KEY);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Settings: online elevation tiles', () => {
  it('defaults to AWS Terrain Tiles, can be switched off, and resets the template', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <SettingsDialog
        open
        onClose={() => undefined}
        themePreference="system"
        onThemeChange={() => undefined}
      />,
    );
    const toggle = screen.getByLabelText('Allow fetching elevation tiles from the internet');
    const template = screen.getByLabelText('Tile URL template');
    const reset = screen.getByRole('button', { name: 'Use AWS Terrain Tiles' });
    expect(toggle).toBeChecked();
    expect(template).toBeEnabled();
    expect(template).toHaveValue(DEFAULT_TILE_TEMPLATE);
    expect(reset).toBeDisabled();

    await user.type(template, 'h');
    expect(getFeatureSettings().demTileTemplate).toBe(`${DEFAULT_TILE_TEMPLATE}h`);
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY) ?? '{}')).toMatchObject({
      onlineDem: true,
      demTileTemplate: `${DEFAULT_TILE_TEMPLATE}h`,
    });
    expect(reset).toBeEnabled();
    await user.click(reset);
    expect(getFeatureSettings().demTileTemplate).toBe(DEFAULT_TILE_TEMPLATE);

    await user.click(toggle);
    expect(getFeatureSettings().onlineDem).toBe(false);
    expect(template).toBeDisabled();
  });
});

describe('OnlineTilesDialog', () => {
  it('previews the area and returns the parsed request', async () => {
    const user = userEvent.setup();
    const onAccept = vi.fn();
    renderWithTheme(
      <OnlineTilesDialog
        open
        template={DEFAULT_TILE_TEMPLATE}
        currentSamples={257}
        onCancel={() => undefined}
        onAccept={onAccept}
      />,
    );
    const coordinates = screen.getByLabelText('Latitude, longitude');
    await user.clear(coordinates);
    await user.type(coordinates, '-33.8688, 151.2093');
    expect(screen.getByTestId('online-tiles-summary')).toHaveTextContent(
      /33\.8688°S 151\.2093°E · 7\.7 km × 7\.7 km · zoom 13/,
    );
    await user.click(screen.getByRole('button', { name: 'Download' }));
    expect(onAccept).toHaveBeenCalledWith({
      lat: -33.8688,
      lon: 151.2093,
      samples: 257,
      spacing: 30,
    });
  });

  it('blocks the download on unreadable coordinates', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <OnlineTilesDialog
        open
        template={DEFAULT_TILE_TEMPLATE}
        onCancel={() => undefined}
        onAccept={() => undefined}
      />,
    );
    await user.clear(screen.getByLabelText('Latitude, longitude'));
    await user.type(screen.getByLabelText('Latitude, longitude'), 'somewhere');
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter a latitude and longitude/);
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
  });
});

function parsed(): ParsedHeight {
  return {
    width: 1200,
    height: 1200,
    data: new Int16Array(0),
    meta: {
      min: -5,
      max: 1840,
      cellX: 77.5,
      cellY: 92.5,
      originX: 0,
      originY: 0,
      name: '',
      format: 'SRTM 3 arc-second tile',
      warnings: ['a warning'],
      nodata: -32768,
    },
    geo: { lat: 46.5, lon: 7.5, crs: 'EPSG:4326', source: 'SRTM' },
  };
}

describe('HeightImportDialog', () => {
  it('shows location, extent, cell size, range and grid, and answers Import / Cancel', async () => {
    const user = userEvent.setup();
    const onAccept = vi.fn();
    const onCancel = vi.fn();
    renderWithTheme(
      <HeightImportDialog
        summary={summariseHeight(parsed(), 'N46E007.hgt')}
        onAccept={onAccept}
        onCancel={onCancel}
      />,
    );
    const body = screen.getByTestId('height-import-summary');
    expect(body).toHaveTextContent('46.5000°N 7.5000°E');
    expect(body).toHaveTextContent('EPSG:4326');
    expect(body).toHaveTextContent('93.0 km × 111.0 km');
    expect(body).toHaveTextContent('1201 × 1201');
    expect(body).toHaveTextContent('-5 … 1840 m');
    expect(body).toHaveTextContent('1200 × 1200 cells');
    expect(body).toHaveTextContent('a warning');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    expect(onAccept).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders nothing without a summary', () => {
    renderWithTheme(<HeightImportDialog summary={null} onAccept={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByTestId('height-import-summary')).toBeNull();
  });
});

describe('status bar location', () => {
  const props = {
    message: 'Ready',
    progress: null,
    viewport: { width: 10, height: 10, dpr: 1 },
    kernel: { status: 'ready', version: '1' },
    themeMode: 'light',
  } as unknown as ComponentProps<typeof StatusBar>;

  it('is absent without a location and shows the centre, then the cursor, with one', () => {
    renderWithTheme(<StatusBar {...props} />);
    expect(screen.queryByTestId('status-geo')).toBeNull();
    cleanup();

    const document = createDefaultDocument();
    document.settings.grid_size = [102, 102];
    document.settings.grid_spacing = [30, 30, 1];
    document.geo = {
      lat: 46.5,
      lon: 7.5,
      crs: 'EPSG:4326',
      cellMetres: [30, 30],
      northUp: true,
      source: 'SRTM',
    };
    act(() => useSceneStore.getState().replaceDocument(document));
    renderWithTheme(<StatusBar {...props} />);
    expect(screen.getByTestId('status-geo')).toHaveTextContent('46.5000°N 7.5000°E');
    act(() =>
      useUiStore.setState({ topoCursor: { x: 1500, y: 1500 + 111000, elevation: 0 } } as never),
    );
    cleanup();
    renderWithTheme(<StatusBar {...props} />);
    expect(screen.getByTestId('status-geo')).toHaveTextContent('47.4986°N 7.5000°E');
    act(() => useUiStore.setState({ topoCursor: null } as never));
  });
});
