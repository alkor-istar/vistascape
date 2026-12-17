import { useMemo, useState } from 'react';
import styled from 'styled-components';

import { Button, ColorSlot, NumberField, SelectField } from '@/app/ui';
import { gradientWrites, parseHex, rgbToHex, type GradientSpace } from '@/scene/colourSpace';
import { selectDocument, useSceneStore } from '@/scene/store';

import { applyGradient, lockedSlots } from '../colours/materialEdits';

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
`;

const Bar = styled.div`
  display: flex;
  height: 18px;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const Cell = styled.span`
  flex: 1 1 0;
  min-width: 0;
`;

const StopRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
`;

interface Stop {
  t: number;
  rgb: [number, number, number];
}

export interface GradientBarProps {
  /** The selected slots (at least two), ascending. */
  slots: readonly number[];
  onApplied?: (written: number) => void;
}

/**
 * Gradient across the selected slots: two end stops (taken from the end slots'
 * colours, editable) plus optional middle stops, interpolated in OKLCH or RGB,
 * previewed as a strip of the colours it will write before it is applied.
 * Locked slots stay as they are.
 */
export function GradientBar({ slots, onApplied }: GradientBarProps) {
  const document = useSceneStore(selectDocument);
  const ordered = useMemo(() => [...slots].sort((a, b) => a - b), [slots]);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const colours = document.colours.slots;
  // Reset the stops whenever the selected run changes (adjust-state-in-render).
  const runKey = `${first}-${last}-${ordered.length}`;
  const [shownKey, setShownKey] = useState(runKey);
  const [stops, setStops] = useState<Stop[]>(() => endStops(colours, first, last));
  const [space, setSpace] = useState<GradientSpace>('oklch');
  if (shownKey !== runKey) {
    setShownKey(runKey);
    setStops(endStops(colours, first, last));
  }

  const preview = useMemo(() => gradientWrites(ordered, stops, space), [ordered, stops, space]);
  const locked = lockedSlots(document);

  const setStop = (index: number, patch: Partial<Stop>) =>
    setStops((current) => current.map((stop, i) => (i === index ? { ...stop, ...patch } : stop)));

  return (
    <Root role="group" aria-label="Gradient">
      <Bar aria-hidden data-testid="gradient-preview">
        {preview.map((write) => (
          <Cell key={write.slot} style={{ background: rgbToHex(write.rgb) }} />
        ))}
      </Bar>
      {stops.map((stop, index) => {
        const end = index === 0 || index === stops.length - 1;
        return (
          <StopRow key={index}>
            <ColorSlot
              color={rgbToHex(stop.rgb)}
              ariaLabel={`Gradient stop ${index + 1} colour`}
              onChange={(value) => {
                const rgb = parseHex(value);
                if (rgb) setStop(index, { rgb });
              }}
            />
            <NumberField
              value={Math.round(stop.t * 100)}
              min={0}
              max={100}
              step={1}
              unit="%"
              width={40}
              height={26}
              fontSize={12}
              stepperWidth={16}
              inputPadding={3}
              disabled={end}
              ariaLabel={`Gradient stop ${index + 1} position`}
              onChange={(value) => setStop(index, { t: value / 100 })}
            />
            {!end ? (
              <Button
                size="sm"
                square
                aria-label={`Remove gradient stop ${index + 1}`}
                onClick={() => setStops((current) => current.filter((_, i) => i !== index))}
              >
                ✕
              </Button>
            ) : null}
          </StopRow>
        );
      })}
      <StopRow>
        <SelectField<GradientSpace>
          ariaLabel="Gradient colour space"
          value={space}
          width={110}
          options={[
            { label: 'OKLCH', value: 'oklch' },
            { label: 'RGB', value: 'rgb' },
          ]}
          onChange={setSpace}
        />
        <Button
          size="sm"
          onClick={() =>
            setStops((current) => {
              const middle = gradientWrites([0, 1, 2], current, space)[1]!;
              const added: Stop = { t: 0.5, rgb: [middle.rgb[0], middle.rgb[1], middle.rgb[2]] };
              const next: Stop[] = [...current.slice(0, -1), added, current[current.length - 1]!];
              return next.sort((a, b) => a.t - b.t);
            })
          }
        >
          Add stop
        </Button>
        <Button
          size="sm"
          disabled={ordered.length < 2}
          onClick={() => {
            const written = applyGradient(ordered, stops, space);
            onApplied?.(written.length);
          }}
        >
          Apply
        </Button>
        <span>
          {ordered.filter((slot) => locked.has(slot)).length > 0
            ? `${ordered.filter((slot) => locked.has(slot)).length} locked slot(s) stay.`
            : ''}
        </span>
      </StopRow>
    </Root>
  );
}

function endStops(
  colours: readonly { rgb: readonly number[] }[],
  first: number | undefined,
  last: number | undefined,
): Stop[] {
  const a = colours[first ?? 0]?.rgb ?? [0, 0, 0];
  const b = colours[last ?? 0]?.rgb ?? [0, 0, 0];
  return [
    { t: 0, rgb: [a[0]!, a[1]!, a[2]!] },
    { t: 1, rgb: [b[0]!, b[1]!, b[2]!] },
  ];
}
