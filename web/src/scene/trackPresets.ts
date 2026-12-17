/**
 * Keyframe track presets (usability plan U8): ready-made tracks built from the
 * open scene's current values. Each returns tracks over `frames` expanded path
 * frames; applying one is a single undo step (`trackEdits.addTracks`).
 */
import { solarPosition, sceneSunAngles } from '@/render/sunPosition';

import type { SceneDocument, TrackKey, TrackTarget } from './document';
import { oklchToRgb8, rgbToOklch } from './colourSpace';

export interface TrackPreset {
  id: 'time-lapse' | 'weather' | 'seasons';
  label: string;
  description: string;
}

export const TRACK_PRESETS: readonly TrackPreset[] = [
  {
    id: 'time-lapse',
    label: 'Time-lapse',
    description:
      'A sun arc over one day (sunrise to sunset) from the scene date, UTC offset and location.',
  },
  {
    id: 'weather',
    label: 'Weather',
    description: 'Haze builds up and clears again while the exposure dips and recovers.',
  },
  {
    id: 'seasons',
    label: 'Seasons',
    description: 'Snow line and foliage / under-tree colours cycle through a year.',
  },
];

export interface PresetTrack {
  target: TrackTarget;
  keys: TrackKey[];
}

const key = (
  frame: number,
  value: number | number[],
  ease: TrackKey['ease'] = 'smooth',
): TrackKey => ({
  frame: Math.round(frame),
  value,
  ease,
});

/** The location a time-lapse uses: the imported `document.geo`, else the settings' own. */
export function timeLapseLocation(document: SceneDocument): {
  latitude: number;
  longitude: number;
  source: 'geo' | 'settings';
} {
  const geo = document.geo;
  if (geo && Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) {
    return { latitude: geo.lat, longitude: geo.lon, source: 'geo' };
  }
  const [latitude = 0, longitude = 0] = document.settings.geo_location;
  return { latitude, longitude, source: 'settings' };
}

/**
 * Sun azimuth and declination tracks for one day. The sun is sampled every
 * half hour between the first and last time it is above the horizon (plus one
 * sample each side); azimuth is unwrapped so it never sweeps backwards across
 * the south wrap-around. Returns [] when the sun never rises.
 */
export function timeLapseTracks(document: SceneDocument, frames: number): PresetTrack[] {
  const { latitude, longitude } = timeLapseLocation(document);
  const [year = 2026, month = 6, day = 21] = document.settings.sun_datetime;
  const offset = document.settings.utc_offset_h;
  const samples: { hour: number; azimuth: number; declination: number; up: boolean }[] = [];
  for (let step = 0; step <= 47; step += 1) {
    const hour = step / 2;
    const whole = Math.floor(hour);
    const position = solarPosition(
      { year, month, day, hour: whole, minute: (hour - whole) * 60 },
      offset,
      latitude,
      longitude,
    );
    const angles = sceneSunAngles(position);
    samples.push({
      hour,
      azimuth: angles.sun_azimuth,
      declination: angles.sun_declination,
      up: position.elevation > 0,
    });
  }
  const first = samples.findIndex((sample) => sample.up);
  const last = samples.map((sample) => sample.up).lastIndexOf(true);
  if (first < 0) return [];
  const from = Math.max(0, first - 1);
  const to = Math.min(samples.length - 1, last + 1);
  const span = samples[to]!.hour - samples[from]!.hour;
  const chosen = samples.slice(from, to + 1);
  // Unwrap the bearing so consecutive samples differ by the real step.
  let previous = chosen[0]!.azimuth;
  const azimuths = chosen.map((sample, index) => {
    if (index === 0) return previous;
    let value = sample.azimuth;
    while (value - previous > 180) value -= 360;
    while (value - previous < -180) value += 360;
    previous = value;
    return value;
  });
  const frameAt = (hour: number): number =>
    span <= 0 ? 0 : ((hour - chosen[0]!.hour) / span) * Math.max(1, frames - 1);
  return [
    {
      target: { kind: 'setting', id: 'sun_azimuth' },
      keys: chosen.map((sample, index) => key(frameAt(sample.hour), azimuths[index]!, 'linear')),
    },
    {
      target: { kind: 'setting', id: 'sun_declination' },
      keys: chosen.map((sample) => key(frameAt(sample.hour), sample.declination, 'linear')),
    },
  ];
}

export function weatherTracks(document: SceneDocument, frames: number): PresetTrack[] {
  const last = Math.max(1, frames - 1);
  const { haze, exposure } = document.settings;
  const hazeBase = Math.max(1, haze);
  return [
    {
      target: { kind: 'setting', id: 'haze' },
      keys: [key(0, haze), key(last / 2, Math.round(hazeBase * 2.5)), key(last, haze)],
    },
    {
      target: { kind: 'setting', id: 'exposure' },
      keys: [
        key(0, exposure),
        key(last / 2, Math.max(0, Math.round(exposure * 0.8))),
        key(last, exposure),
      ],
    },
  ];
}

const FOLIAGE_SLOTS = [0x22, 0x23, 0x24, 0x25];
const UNDER_TREE_SLOTS = [0x38, 0x39, 0x3a, 0x3b];

type Shift = (l: number, c: number, h: number) => [number, number, number];

function shifted(rgb: readonly number[], change: Shift): [number, number, number] {
  const lch = rgbToOklch(rgb);
  const [l, c, h] = change(lch.l, lch.c, lch.h);
  return oklchToRgb8({ l, c, h }).rgb;
}

export function seasonsTracks(document: SceneDocument, frames: number): PresetTrack[] {
  const last = Math.max(1, frames - 1);
  const at = (fraction: number): number => last * fraction;
  const out: PresetTrack[] = [];
  const snow = document.settings.snow_line;
  out.push({
    target: { kind: 'setting', id: 'snow_line' },
    keys: [
      key(0, snow),
      key(at(0.25), Math.round(snow * 1.4)),
      key(at(0.5), snow),
      key(at(0.75), Math.round(snow * 0.55)),
      key(last, snow),
    ],
  });
  const colourTrack = (slot: number, autumn: Shift, winter: Shift): void => {
    const base = document.colours.slots[slot]?.rgb;
    if (!base) return;
    out.push({
      target: { kind: 'colour', slot, channel: 'rgb' },
      keys: [
        key(0, [...base]),
        key(at(0.5), [...base]),
        key(at(0.7), shifted(base, autumn)),
        key(at(0.85), shifted(base, winter)),
        key(last, [...base]),
      ],
    });
  };
  for (const slot of FOLIAGE_SLOTS) {
    colourTrack(
      slot,
      (l, c) => [l, c * 1.1, 65],
      (l, c, h) => [l * 0.9, c * 0.2, h],
    );
  }
  for (const slot of UNDER_TREE_SLOTS) {
    colourTrack(
      slot,
      (l, c) => [l, c, 75],
      (l, c, h) => [Math.min(1, l * 1.25 + 0.05), c * 0.25, h],
    );
  }
  return out;
}

/** The tracks of a preset over `frames` frames. */
export function presetTracks(
  id: TrackPreset['id'],
  document: SceneDocument,
  frames: number,
): PresetTrack[] {
  if (id === 'time-lapse') return timeLapseTracks(document, frames);
  if (id === 'weather') return weatherTracks(document, frames);
  return seasonsTracks(document, frames);
}
