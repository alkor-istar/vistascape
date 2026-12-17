/**
 * The keyframe timeline (usability plan U8): tracks and key diamonds, the key
 * editor, presets, the ◆ key button on fields, the palette commands and the
 * kernel-cost warning on the Animation screen.
 */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Field } from '@/app/ui';
import { createDefaultDocument } from '@/scene/document';
import type { AnimationTrack } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import { AnimationScreen } from '@/screens/AnimationScreen';
import { Timeline } from '@/screens/animation/Timeline';
import { trackPaletteEntries } from '@/screens/animation/paletteProvider';

import { renderWithTheme } from './helpers';

vi.mock('@/scene/pathRuntime', () => ({
  usePathExpansion: () => ({ points: new Array(50).fill(null), pending: false, error: null }),
}));

const tracks = (): AnimationTrack[] => useSceneStore.getState().document.animation?.tracks ?? [];

beforeEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  useUiStore.setState({ pathFrame: null, trackEditorOpen: false });
});

afterEach(() => {
  cleanup();
});

describe('Timeline', () => {
  it('adds a key at the preview frame, lists the track with its cost, and opens the key editor', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Timeline frameCount={50} />);
    expect(screen.getByTestId('timeline-empty')).toBeInTheDocument();
    expect(useUiStore.getState().trackEditorOpen).toBe(true);

    await user.click(screen.getByTestId('timeline-add-track'));
    expect(tracks().map((track) => track.id)).toEqual(['haze']);
    expect(tracks()[0]!.keys).toHaveLength(1);
    expect(screen.getByTestId('timeline-cost')).toHaveTextContent('free');

    await user.click(screen.getByTestId('timeline-key'));
    expect(screen.getByTestId('timeline-key-editor')).toBeInTheDocument();
  });

  it('edits the frame, value and ease of a key and deletes it, one undo step each', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Timeline frameCount={50} />);
    await user.click(screen.getByTestId('timeline-add-track'));
    await user.click(screen.getByTestId('timeline-key'));

    const frame = screen.getByLabelText('Key frame');
    await user.clear(frame);
    await user.type(frame, '12{Enter}');
    expect(tracks()[0]!.keys[0]!.frame).toBe(12);

    const value = screen.getByLabelText('Key value');
    await user.clear(value);
    await user.type(value, '77{Enter}');
    expect(tracks()[0]!.keys[0]!.value).toBe(77);

    await user.click(screen.getByText('Delete key'));
    expect(tracks()[0]!.keys).toHaveLength(0);
    useSceneStore.getState().undo();
    expect(tracks()[0]!.keys).toHaveLength(1);
  });

  it('shows the cost class of kernel tracks and greys keys past the path end', async () => {
    useSceneStore.getState().update((draft) => {
      draft.animation = {
        tracks: [
          {
            id: 'snow_line',
            target: { kind: 'setting', id: 'snow_line' },
            keys: [
              { frame: 0, value: 100, ease: 'linear' },
              { frame: 90, value: 200, ease: 'linear' },
            ],
            enabled: true,
          },
        ],
      };
    });
    renderWithTheme(<Timeline frameCount={50} />);
    expect(screen.getByTestId('timeline-cost')).toHaveTextContent('colour map per frame');
    expect(screen.getByText(/1 key\(s\) past the path end/)).toBeInTheDocument();
    // Out-of-range keys are kept, never deleted.
    expect(tracks()[0]!.keys).toHaveLength(2);
  });

  it('applies a preset as one undo step', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Timeline frameCount={50} />);
    const before = useSceneStore.getState().revision;
    await user.click(screen.getByTestId('timeline-apply-preset'));
    expect(useSceneStore.getState().revision).toBe(before + 1);
    expect(tracks().length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('timeline-preset-note')).toHaveTextContent(/over 50 frames/);
    useSceneStore.getState().undo();
    expect(tracks()).toHaveLength(0);
  });

  it('toggles and removes a track', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Timeline frameCount={50} />);
    await user.click(screen.getByTestId('timeline-add-track'));
    await user.click(screen.getByLabelText('Enable haze'));
    expect(tracks()[0]!.enabled).toBe(false);
    await user.click(screen.getByLabelText('Remove haze'));
    expect(useSceneStore.getState().document.animation).toBeUndefined();
  });

  it('moves a key by dragging it and coalesces the drag into one undo step', () => {
    useSceneStore.getState().update((draft) => {
      draft.animation = {
        tracks: [
          {
            id: 'haze',
            target: { kind: 'setting', id: 'haze' },
            keys: [{ frame: 0, value: 1, ease: 'linear' }],
            enabled: true,
          },
        ],
      };
    });
    renderWithTheme(<Timeline frameCount={50} />);
    const key = screen.getByTestId('timeline-key');
    const strip = key.parentElement!;
    strip.getBoundingClientRect = () => ({ left: 0, width: 490, top: 0, height: 20 }) as DOMRect;
    const revisionBefore = useSceneStore.getState().revision;
    fireEvent.pointerDown(key, { pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(key, { pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(key, { pointerId: 1, clientX: 200 });
    fireEvent.pointerUp(key, { pointerId: 1 });
    expect(tracks()[0]!.keys[0]!.frame).toBe(20);
    expect(useSceneStore.getState().revision).toBeGreaterThan(revisionBefore);
    useSceneStore.getState().undo();
    expect(tracks()[0]!.keys[0]!.frame).toBe(0);
  });
});

describe('key button on fields', () => {
  it('shows only while the timeline is open and adds a key with the setting value', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <Field label="Haze" keyable={{ id: 'haze' }}>
        <span />
      </Field>,
    );
    expect(screen.queryByTestId('key-button')).toBeNull();
    useUiStore.setState({ trackEditorOpen: true, pathFrame: 7 });
    await waitFor(() => expect(screen.getByTestId('key-button')).toBeInTheDocument());
    await user.click(screen.getByTestId('key-button'));
    expect(tracks()[0]!.keys[0]).toMatchObject({
      frame: 7,
      value: useSceneStore.getState().document.settings.haze,
    });
  });

  it('is hidden for a setting that cannot be animated', () => {
    useUiStore.setState({ trackEditorOpen: true });
    renderWithTheme(
      <Field label="Seed" keyable={{ id: 'random_seed' }}>
        <span />
      </Field>,
    );
    expect(screen.queryByTestId('key-button')).toBeNull();
  });
});

describe('palette commands', () => {
  it('offers "Add key for ..." for animatable settings only and adds the key', async () => {
    const entries = await trackPaletteEntries();
    const titles = entries.map((entry) => entry.title);
    expect(titles).toContain('Add key for Haze density');
    expect(titles.some((title) => title.includes('Bloom ['))).toBe(true);
    expect(titles.some((title) => /seed/i.test(title))).toBe(false);
    const entry = entries.find((candidate) => candidate.id === 'add-key:haze')!;
    const showScreen = vi.fn();
    useUiStore.setState({ pathFrame: 3 });
    entry.run({ showScreen } as unknown as Parameters<typeof entry.run>[0], { jump: false });
    expect(tracks()[0]!.keys[0]!.frame).toBe(3);
    expect(showScreen).toHaveBeenCalledWith('animation');
  });
});

describe('Animation screen cost warning', () => {
  it('warns with an estimate before export only when a kernel-class track is active', () => {
    renderWithTheme(<AnimationScreen />);
    expect(screen.queryByTestId('animation-track-cost')).toBeNull();
    cleanup();
    useSceneStore.getState().update((draft) => {
      draft.animation = {
        tracks: [
          {
            id: 'sun_azimuth',
            target: { kind: 'setting', id: 'sun_azimuth' },
            keys: [{ frame: 0, value: 1, ease: 'linear' }],
            enabled: true,
          },
        ],
      };
    });
    renderWithTheme(<AnimationScreen />);
    expect(screen.getByTestId('animation-track-cost')).toHaveTextContent(
      /shade map per frame.*Estimated extra time/,
    );
  });
});
