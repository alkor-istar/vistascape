/**
 * Tablet touch pass (Android plan §4.7): per-screen touch-density behaviour.
 * Desktop (compact density) keeps its titles, keys and layout.
 */
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ImageWindow } from '@/app/ImageWindow';
import { PathProfile } from '@/screens/path/PathProfile';
import { PlacementScreen } from '@/screens/PlacementScreen';
import { WaterScreen } from '@/screens/WaterScreen';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { renderTouch, renderWithTheme } from './helpers';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  useUiStore.setState({ placement: 'none', selection: null });
});

describe('Water tool hints', () => {
  it('are visible captions at touch density and not hover titles', () => {
    renderTouch(<WaterScreen />);
    expect(screen.getByTestId('water-hint-river')).toHaveTextContent(/tapping the topo map/);
    expect(screen.getByTestId('water-hint-lake')).toBeVisible();
    expect(screen.getByTestId('water-hint-seaLevel')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create river' })).not.toHaveAttribute('title');
  });

  it('stay title-only on desktop', () => {
    renderWithTheme(<WaterScreen />);
    expect(screen.queryByTestId('water-hint-river')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create river' })).toHaveAttribute('title');
  });
});

describe('Placement delete', () => {
  const withHouse = (): void => {
    useSceneStore.getState().update((draft) => {
      draft.objects = [{ type: 'house1', cell: [3, 4], rotation: 0 }];
    });
    useUiStore.setState({ selection: { kind: 'object', cell: [3, 4] } });
  };

  it('the visible Delete button removes the selection in one undo step', () => {
    withHouse();
    renderTouch(<PlacementScreen />);
    const before = useSceneStore.getState().past.length;
    fireEvent.click(screen.getByTestId('tool-delete'));
    expect(useSceneStore.getState().document.objects).toEqual([]);
    expect(useSceneStore.getState().past.length).toBe(before + 1);
    useSceneStore.getState().undo();
    expect(useSceneStore.getState().document.objects).toHaveLength(1);
  });

  it('is disabled with nothing selected and the note drops the key wording', () => {
    renderTouch(<PlacementScreen />);
    expect(screen.getByTestId('tool-delete')).toBeDisabled();
    expect(screen.queryByText(/or Esc/)).toBeNull();
  });

  it('desktop keeps the key wording', () => {
    renderWithTheme(<PlacementScreen />);
    expect(screen.getByText(/or Esc/)).toBeInTheDocument();
  });
});

describe('Path profile steppers', () => {
  const points = Array.from({ length: 30 }, (_, i) => ({
    x: i,
    y: 0,
    z: 100,
    bank: 0,
    heading: 0,
    pitch: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  }));

  it('step the frame like the keys and clamp at the ends', () => {
    const onFrameChange = vi.fn();
    renderTouch(<PathProfile points={points as never} frame={5} onFrameChange={onFrameChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next frame' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByRole('button', { name: 'Previous frame' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(4);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 frames' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(15);
    fireEvent.click(screen.getByRole('button', { name: 'Back 10 frames' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(0);
    fireEvent.click(screen.getByRole('button', { name: 'Go to the last frame' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(29);
    fireEvent.click(screen.getByRole('button', { name: 'Go to the first frame' }));
    expect(onFrameChange).toHaveBeenLastCalledWith(0);
  });

  it('are absent on desktop', () => {
    renderWithTheme(<PathProfile points={points as never} frame={5} onFrameChange={vi.fn()} />);
    expect(screen.queryByTestId('path-profile-steps')).toBeNull();
  });
});

describe('Image window pan pad', () => {
  const large = { width: 1600, height: 1200, dataUrl: 'data:image/png;base64,AAAA' };
  const props = {
    open: true,
    image: large,
    status: null,
    onClose: vi.fn(),
    onSavePng: vi.fn(),
    onSaveJpeg: vi.fn(),
    onSaveBmp: vi.fn(),
    onSaveTarga: vi.fn(),
    onCopy: vi.fn(),
  };

  it('lays the five targets out as a corner pad at touch density', () => {
    renderTouch(<ImageWindow {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show at 1:1' }));
    const pad = screen.getByTestId('image-pan-pad');
    expect(pad.querySelectorAll('[data-pan]')).toHaveLength(5);
    expect(getComputedStyle(pad).display).toBe('grid');
  });

  it('keeps the plain row on desktop', () => {
    renderWithTheme(<ImageWindow {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show at 1:1' }));
    expect(getComputedStyle(screen.getByTestId('image-pan-pad')).display).toBe('flex');
  });
});
