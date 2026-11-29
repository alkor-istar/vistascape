/**
 * The wave direction dial (docs/user-guide.md, control 0x537).
 *
 * The renderer's Water screen draws a round dial with a needle and opens the
 * shared `getvect` polar picker on a click; VistaScape replaces the picker with
 * this dial (the plan's port note: "show the needle on a small compass in the
 * panel"). The stored value is `wave_source` in degrees, and the needle is
 * drawn at that bearing clockwise from north — the startup value 45 points
 * up-right, which is what the renderer's dial shows.
 *
 * The picker's own convention (`wave_source = 180 - azimuth`, declination
 * ignored) is recorded in `docs/user-guide.md`; VistaScape keeps the stored
 * value identical and only changes how it is edited.
 */
import { useId } from 'react';
import styled from 'styled-components';

import { NumberField } from '@/app/ui';

const SIZE = 132;
const CENTRE = SIZE / 2;
const RADIUS = 52;

const Frame = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  min-width: 0;
`;

const Plot = styled.svg`
  cursor: crosshair;
  touch-action: none;
  color: ${({ theme }) => theme.canvasText};
`;

const Caption = styled.span`
  font-size: 10px;
  color: ${({ theme }) => theme.app.textMuted};
`;

/** The needle offset for a `wave_source` bearing (clockwise from north). */
export function needleOffset(source: number): [number, number] {
  const a = (source * Math.PI) / 180;
  return [Math.sin(a) * RADIUS, -Math.cos(a) * RADIUS];
}

/** A click offset from the centre → `wave_source` in degrees, clockwise from north. */
export function pickSource(dx: number, dy: number): number {
  if (dx === 0 && dy === 0) return 0;
  const degrees = (Math.atan2(dx, -dy) * 180) / Math.PI;
  return Math.trunc(degrees);
}

export interface WaveDirectionDialProps {
  /** `wave_source` in degrees. */
  value: number;
  onChange: (value: number) => void;
}

export function WaveDirectionDial({ value, onChange }: WaveDirectionDialProps) {
  const id = useId();
  const [dx, dy] = needleOffset(value);
  return (
    <Frame>
      <Plot
        width={SIZE}
        height={SIZE}
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        role="img"
        aria-label="Wave direction"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const x = ((event.clientX - rect.left) / rect.width) * SIZE;
          const y = ((event.clientY - rect.top) / rect.height) * SIZE;
          onChange(pickSource(x - CENTRE, y - CENTRE));
        }}
      >
        <defs>
          <radialGradient id={`${id}-fill`}>
            <stop offset="0%" stopColor="rgba(255,255,255,0.35)" />
            <stop offset="100%" stopColor="rgba(255,255,255,0.05)" />
          </radialGradient>
        </defs>
        <circle
          cx={CENTRE}
          cy={CENTRE}
          r={RADIUS}
          fill={`url(#${id}-fill)`}
          stroke="currentColor"
          strokeWidth={1}
        />
        {[15, 30, 45, 60, 75].map((ring) => (
          <circle
            key={ring}
            cx={CENTRE}
            cy={CENTRE}
            r={(ring / 90) * RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.22}
            strokeWidth={1}
          />
        ))}
        <line
          x1={CENTRE}
          y1={CENTRE}
          x2={CENTRE + dx}
          y2={CENTRE + dy}
          stroke="currentColor"
          strokeWidth={2}
        />
        <circle cx={CENTRE + dx} cy={CENTRE + dy} r={3.5} fill="currentColor" />
        <text x={CENTRE} y={10} textAnchor="middle" fontSize={9} fill="currentColor">
          N
        </text>
        <text x={SIZE - 8} y={CENTRE + 3} textAnchor="middle" fontSize={9} fill="currentColor">
          E
        </text>
        <text x={CENTRE} y={SIZE - 2} textAnchor="middle" fontSize={9} fill="currentColor">
          S
        </text>
        <text x={8} y={CENTRE + 3} textAnchor="middle" fontSize={9} fill="currentColor">
          W
        </text>
      </Plot>
      <NumberField
        value={value}
        step={1}
        width={64}
        unit="°"
        ariaLabel="Wave direction"
        onChange={(next) => onChange(Math.round(next))}
      />
      <Caption>Wave direction</Caption>
    </Frame>
  );
}
