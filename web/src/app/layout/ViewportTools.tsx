import {
  ArrowLeftRight,
  BookmarkPlus,
  Maximize,
  MoreHorizontal,
  Orbit,
  Plane,
  Sun as SunIcon,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import styled, { css } from 'styled-components';

import { Button, isTouch, useDensity, pushToast, TOUCH_TARGET_PX } from '@/app/ui';
import { placementHint } from '@/app/layout/viewportGestures';
import { currentRenderMode } from '@/render/features';
import { sunMarker } from '@/render/navigation';
import { getPreviewLightOverride, subscribePreviewLightOverride } from '@/render/previewLight';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore, type ViewportTool } from '@/scene/uiState';
import { deleteView, recallView, saveCurrentView } from '@/scene/views';

const Strip = styled.div`
  position: absolute;
  top: 6px;
  right: 8px;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  max-width: 70%;
`;

const Select = styled.select`
  height: 26px;
  max-width: 130px;
  font-size: 12px;
  ${(props) =>
    isTouch(props) &&
    css`
      height: ${TOUCH_TARGET_PX}px;
      font-size: 16px;
    `}
`;

const Hint = styled.div`
  position: absolute;
  bottom: 6px;
  left: 8px;
  font-size: 11px;
  color: #8f9891;
  pointer-events: none;
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.6);
`;

const Note = styled(Hint)`
  left: auto;
  right: 8px;
  color: #d8c07a;
`;

/** Sized and centred like the letterboxed canvas so marker coordinates line up. */
const Gizmo = styled.div`
  position: absolute;
  pointer-events: none;
`;

const Sun = styled.div<{ $onScreen: boolean }>`
  position: absolute;
  width: 18px;
  height: 18px;
  margin: -9px 0 0 -9px;
  border-radius: 50%;
  background: #ffd24a;
  box-shadow:
    0 0 0 2px rgba(0, 0, 0, 0.55),
    0 0 12px 3px rgba(255, 210, 74, 0.7);
  opacity: ${({ $onScreen }) => ($onScreen ? 0.95 : 0.7)};
`;

const Arrow = styled.div`
  position: absolute;
  width: 0;
  height: 0;
  border-left: 7px solid #ffd24a;
  border-top: 5px solid transparent;
  border-bottom: 5px solid transparent;
  transform-origin: 0 50%;
`;

export interface ViewportToolsProps {
  /** The letterboxed frame inside the viewport, CSS pixels. */
  frame: { width: number; height: number };
  /** Frame the whole terrain (the `F` key). */
  onFrameAll: () => void;
  /** Swap the viewport with the topographic map. */
  onSwap?: () => void;
  /** True when the viewport is in the sidebar (map in the centre). */
  swapped?: boolean;
}

const TOOLS: readonly { id: ViewportTool; label: string; title: string; icon: LucideIcon }[] = [
  {
    id: 'orbit',
    icon: Orbit,
    label: 'Orbit',
    title: 'Left-drag orbits the camera around the target',
  },
  {
    id: 'fly',
    icon: Plane,
    label: 'Fly',
    title: 'Left button idle; WASD/QE fly, right-drag looks',
  },
  {
    id: 'sun',
    icon: SunIcon,
    label: 'Sun',
    title: 'Left-drag moves the sun (hold L for a momentary Sun tool)',
  },
];

/**
 * The viewport's overlay (usability plan U4): the tool strip, the saved-views
 * controls, the sun gizmo and the armed-placement prompt.
 */
export function ViewportTools({ frame, onFrameAll, onSwap, swapped = false }: ViewportToolsProps) {
  // Shown by default; collapsed by default on touch devices.
  const touchDensity = useDensity() === 'touch';
  const [open, setOpen] = useState(!touchDensity);
  const tool = useUiStore((state) => state.viewportTool);
  const setTool = useUiStore((state) => state.setViewportTool);
  const placement = useUiStore((state) => state.placement);
  const settings = useSceneStore(selectSettings);
  const views = useSceneStore((state) => state.document.views);
  const light = useSyncExternalStore(subscribePreviewLightOverride, getPreviewLightOverride);

  const hint = placementHint(placement);
  const azimuth = light?.azimuth ?? settings.sun_azimuth;
  const declination = light?.declination ?? settings.sun_declination;
  const marker =
    frame.width > 0 && frame.height > 0
      ? sunMarker(settings, azimuth, declination, frame.width, frame.height)
      : null;

  return (
    <>
      {marker ? (
        <Gizmo
          aria-hidden
          data-testid="sun-gizmo"
          style={{ width: frame.width, height: frame.height }}
        >
          {marker.onScreen ? (
            <Sun $onScreen style={{ left: marker.x, top: marker.y }} />
          ) : (
            <Arrow
              style={{
                left: marker.x,
                top: marker.y,
                transform: `translate(-50%, -50%) rotate(${marker.angle}rad)`,
              }}
            />
          )}
        </Gizmo>
      ) : null}
      <Strip data-testid="viewport-tools">
        <Button
          size="sm"
          square
          active={open}
          title="Viewport tools"
          aria-label="Viewport tools"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <MoreHorizontal size={16} aria-hidden />
        </Button>
        {open ? (
          <>
            {TOOLS.map((entry) => (
              <Button
                key={entry.id}
                size="sm"
                square
                active={tool === entry.id}
                title={entry.title}
                aria-label={entry.label}
                aria-pressed={tool === entry.id}
                onClick={() => setTool(entry.id)}
              >
                <entry.icon size={16} aria-hidden />
              </Button>
            ))}
            <Button
              size="sm"
              square
              title="Frame the whole terrain (F)"
              aria-label="Frame all"
              onClick={onFrameAll}
            >
              <Maximize size={16} aria-hidden />
            </Button>
            <Button
              size="sm"
              square
              title="Save the camera as a view (recall with Ctrl+Shift+1..9)"
              aria-label="Save view"
              onClick={() => {
                const view = saveCurrentView();
                pushToast({ tone: 'success', message: `Saved ${view.name}` });
              }}
            >
              <BookmarkPlus size={16} aria-hidden />
            </Button>
            {views && views.length > 0 ? (
              <>
                <Select
                  aria-label="Saved views"
                  value=""
                  onChange={(event) => {
                    if (event.target.value) recallView(event.target.value);
                  }}
                >
                  <option value="">Views…</option>
                  {views.map((view, index) => (
                    <option key={view.id} value={view.id}>
                      {index < 9 ? `${index + 1}. ` : ''}
                      {view.name}
                    </option>
                  ))}
                </Select>
                <Button
                  size="sm"
                  square
                  title="Delete the last saved view"
                  aria-label="Delete the last saved view"
                  onClick={() => {
                    const last = views[views.length - 1];
                    if (last) deleteView(last.id);
                  }}
                >
                  <X size={16} aria-hidden />
                </Button>
              </>
            ) : null}
            {onSwap ? (
              <Button
                size="sm"
                square
                title={
                  swapped
                    ? 'Put the topographic map back in the sidebar and the 3D viewport in the centre'
                    : 'Put the 3D viewport in the sidebar and the topographic map in the centre'
                }
                aria-label="Swap views"
                aria-pressed={swapped}
                onClick={onSwap}
              >
                <ArrowLeftRight size={16} aria-hidden />
              </Button>
            ) : null}
          </>
        ) : null}
      </Strip>
      {hint ? <Hint aria-hidden>{hint}</Hint> : null}
      {light && currentRenderMode() === 'classic' ? (
        <Note aria-live="polite">shading updates on release</Note>
      ) : null}
    </>
  );
}
