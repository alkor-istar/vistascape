import { useId } from 'react';
import styled from 'styled-components';

/**
 * A 2-D direction picker for the sun and the strata stacking direction
 * (docs/user-guide.md, docs/user-guide.md): a polar plot whose
 * centre is declination 90 and whose rim is declination 0, with azimuth
 * counter-clockwise from north (west positive, east negative).
 *
 * The mapping is the renderer's `getvect` dialog: with the click offset
 * `(dx, dy)` from the centre and `R` the outer radius,
 * `declination = trunc(90 - r·90/R)` and `azimuth = trunc(atan2(-dx, -dy))`.
 */

const SIZE = 148;
const CENTRE = SIZE / 2;
const RADIUS = 60;

const Frame = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
`;

const Plot = styled.svg`
  cursor: crosshair;
  touch-action: none;
`;

const Caption = styled.span`
  font-size: 10px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface PolarPickerProps {
  /** Degrees above the horizon, 0 (rim) … 90 (centre). */
  declination: number;
  /** Degrees counter-clockwise from north. */
  azimuth: number;
  onChange: (declination: number, azimuth: number) => void;
  ariaLabel: string;
  caption?: string;
}

/** The offset of a direction from the plot centre, in SVG units. */
export function directionOffset(declination: number, azimuth: number): [number, number] {
  const r = ((90 - Math.max(0, Math.min(90, declination))) / 90) * RADIUS;
  const a = (azimuth * Math.PI) / 180;
  return [-r * Math.sin(a), -r * Math.cos(a)];
}

/** The renderer picker mapping: a click offset from the centre → (decl, az). */
export function pickDirection(
  dx: number,
  dy: number,
  radius: number = RADIUS,
): { declination: number; azimuth: number } {
  const r = Math.min(Math.hypot(dx, dy), radius);
  // atan2(-0, …) is −0 or −π depending on the other sign, so normalise it:
  // the centre and due north are azimuth 0, never −0/−180.
  const raw = dx === 0 && dy === 0 ? 0 : Math.trunc((Math.atan2(-dx, -dy) * 180) / Math.PI);
  return {
    declination: Math.max(0, Math.min(90, Math.trunc(90 - (r * 90) / radius))),
    azimuth: raw === 0 ? 0 : raw,
  };
}

export function PolarPicker({
  declination,
  azimuth,
  onChange,
  ariaLabel,
  caption,
}: PolarPickerProps) {
  const id = useId();
  const [dx, dy] = directionOffset(declination, azimuth);
  const rings = [75, 60, 45, 30, 15];
  return (
    <Frame>
      <Plot
        width={SIZE}
        height={SIZE}
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        role="img"
        aria-label={ariaLabel}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const x = ((event.clientX - rect.left) / rect.width) * SIZE;
          const y = ((event.clientY - rect.top) / rect.height) * SIZE;
          const picked = pickDirection(x - CENTRE, y - CENTRE);
          onChange(picked.declination, picked.azimuth);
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
        {rings.map((declinationRing) => (
          <circle
            key={declinationRing}
            cx={CENTRE}
            cy={CENTRE}
            r={((90 - declinationRing) / 90) * RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.25}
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
      {caption ? <Caption>{caption}</Caption> : null}
    </Frame>
  );
}
