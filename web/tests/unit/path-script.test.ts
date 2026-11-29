// @vitest-environment node
/**
 * M10 step 3: the path `.SCR` format.
 *
 * A path export is the expanded path's frames: the kernel produces them from a
 * document path (the same expansion the animation renderer uses), and the
 * export prints six `%9.2f` fields per frame with a delta column. Import is
 * the documented approximation — one node per frame, with a speed estimated
 * from the median frame spacing — because a spline cannot be inverted.
 */
import { describe, expect, it } from 'vitest';

import { createDefaultDocument, DEFAULT_PATH_SETTINGS_WORDS } from '@/scene/document';
import { createPathNode, pathNodes, pathSettings } from '@/scene/path';
import {
  formatPathScript,
  importPathScript,
  parsePathScript,
  wrapDegrees,
  type PathFrame,
} from '@/scene/pathScript';

import { loadKernel } from './helpers/kernel';

/** The synthetic path the export tests expand: four air nodes. */
function syntheticPath() {
  const document = createDefaultDocument();
  document.path = {
    settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
    nodes: [
      createPathNode(600, 600, 400, 3000),
      createPathNode(900, 750, 420, 3000),
      createPathNode(1200, 900, 500, 3000),
      createPathNode(1500, 1050, 460, 3000),
    ],
  };
  return document.path;
}

/** Expand a path with the real kernel at full float32 precision. */
async function expandedFrames(): Promise<PathFrame[]> {
  const kernel = await loadKernel();
  const path = syntheticPath();
  const floats = kernel.expandPath(
    JSON.stringify({
      nodes: pathNodes(path),
      settings: pathSettings(path),
      cellX: 30,
      cellY: 30,
    }),
    // An air path ignores the grid; the kernel still wants a (h+2)×(w+2)
    // buffer, and 0×0 cells means 2×2 samples.
    new Int16Array(4),
    0,
    0,
  );
  const frames: PathFrame[] = [];
  for (let at = 0; at < floats.length; at += 12) {
    frames.push({
      x: floats[at]!,
      y: floats[at + 1]!,
      z: floats[at + 2]!,
      bank: floats[at + 3]!,
      heading: floats[at + 4]!,
      pitch: floats[at + 5]!,
    });
  }
  return frames;
}

/** A five-frame export text: 31.47 m of median spacing. */
const SAMPLE_TEXT = [
  'Vista Script File',
  '  CameraX,   CameraY,   CameraZ,      Bank,   Heading,     Pitch,  (delta)',
  '   100.00,    100.00,    100.00,      0.00,      0.00,      0.00, ',
  '   131.47,    100.00,    100.00,      0.00,      0.00,      0.00,  (31.47)',
  '   162.94,    100.00,    100.00,      0.00,      0.00,      0.00,  (31.47)',
  '   194.41,    100.00,    100.00,      0.00,      0.00,      0.00,  (31.47)',
  '   225.88,    100.00,    100.00,      0.00,      0.00,      0.00,  (31.47)',
  '',
].join('\r\n');

describe('path script export', () => {
  it('prints the fixed column header and one frame line per expanded point', async () => {
    const frames = await expandedFrames();
    expect(frames.length).toBeGreaterThan(4);
    const text = formatPathScript(frames);
    const lines = text.split('\r\n');
    // The header and the column line, the frames, and the final empty entry
    // after the closing CRLF.
    expect(lines[0]).toBe('Vista Script File');
    expect(lines[1]).toContain('CameraX,');
    expect(lines.filter((line) => line !== '')).toHaveLength(frames.length + 2);
    for (const line of lines.slice(2, 2 + frames.length)) {
      // Six 9-column fields joined by ", ", then the trailing ", ".
      expect(line).toMatch(/^.{9}, .{9}, .{9}, .{9}, .{9}, .{9}, (?: \(\d+\.\d{2}\))?$/);
    }
    // Formatting is deterministic: the same frames give the same bytes.
    expect(formatPathScript(frames)).toBe(text);
  });

  it('writes the documented field widths and delta column', () => {
    const line = formatPathScript(
      [
        { x: 1, y: -2.5, z: 3.456, bank: 359.93, heading: -190, pitch: 0 },
        { x: 4, y: -2.5, z: 3.456, bank: 0, heading: 0, pitch: 0 },
      ],
      { header: false, lineEnding: '\n' },
    );
    expect(line).toBe(
      '     1.00,     -2.50,      3.46,     -0.07,    170.00,      0.00, \n' +
        '     4.00,     -2.50,      3.46,      0.00,      0.00,      0.00,  (3.00)\n',
    );
  });

  it('writes only the two header lines for an empty path', () => {
    expect(formatPathScript([])).toBe(
      'Vista Script File\r\n' +
        '  CameraX,   CameraY,   CameraZ,      Bank,   Heading,     Pitch,  (delta)\r\n',
    );
  });

  it('wraps bank, heading and pitch into (-180, 180]', () => {
    expect(wrapDegrees(278.8137)).toBeCloseTo(-81.1863, 4);
    expect(wrapDegrees(359.93)).toBeCloseTo(-0.07, 4);
    expect(wrapDegrees(180)).toBeCloseTo(180, 4);
    expect(wrapDegrees(-180)).toBeCloseTo(180, 4);
    expect(wrapDegrees(360)).toBeCloseTo(0, 4);
    expect(wrapDegrees(190)).toBeCloseTo(-170, 4);
    const line = formatPathScript([{ x: 0, y: 0, z: 0, bank: 359.93, heading: -190, pitch: -0 }], {
      header: false,
      lineEnding: '\n',
    });
    expect(line).toBe('     0.00,      0.00,      0.00,     -0.07,    170.00,     -0.00, \n');
  });

  it('parses its own output back to within the printed resolution', async () => {
    const frames = await expandedFrames();
    const parsed = parsePathScript(formatPathScript(frames));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.points).toHaveLength(frames.length);
    parsed.points.forEach((point, index) => {
      const frame = frames[index]!;
      expect(Math.abs(point.x - frame.x)).toBeLessThanOrEqual(0.0051);
      expect(Math.abs(point.y - frame.y)).toBeLessThanOrEqual(0.0051);
      expect(Math.abs(point.z - frame.z)).toBeLessThanOrEqual(0.0051);
      expect(Math.abs(point.pitch - frame.pitch)).toBeLessThanOrEqual(0.0051);
      expect(Math.abs(point.bank - wrapDegrees(frame.bank))).toBeLessThanOrEqual(0.0051);
      expect(Math.abs(point.heading - wrapDegrees(frame.heading))).toBeLessThanOrEqual(0.0051);
    });
  });
});

describe('path script parsing', () => {
  it('accepts the plain six-float frame-line form without a header', () => {
    const parsed = parsePathScript('3800.0000, 1216.6666, 2616.6667, -0.8654, 313.2077, 8.0121\n');
    expect(parsed.points).toEqual([
      { x: 3800, y: 1216.6666, z: 2616.6667, bank: -0.8654, heading: 313.2077, pitch: 8.0121 },
    ]);
    expect(parsed.warnings.join(' ')).toMatch(/Vista Script File/);
  });

  it('tolerates LF, comments, blank lines and skipped commands', () => {
    const text = [
      'Vista Script File',
      '',
      '; a comment',
      'Rem another',
      'LoadLandscape C:\\VistaScape 4.2\\startup.v4s',
      '  10.00,   20.00,   30.00,      0.00,      0.00,      0.00, ',
      '  10.00,   20.00,   30.00, not a number',
      '  12.00,   22.00,   32.00,      0.00,      0.00,      0.00,  (3.46)',
    ].join('\n');
    const parsed = parsePathScript(text);
    expect(parsed.points).toHaveLength(2);
    expect(parsed.points[1]!.x).toBe(12);
    expect(parsed.lines.map((line) => line.kind)).toEqual([
      'header',
      'blank',
      'comment',
      'comment',
      'invalid',
      'frame',
      'invalid',
      'frame',
    ]);
    expect(parsed.warnings).toHaveLength(2);
  });
});

describe('path script import', () => {
  it('imports one node per frame at the frame positions, approximately', () => {
    const parsed = parsePathScript(SAMPLE_TEXT);
    const { path, warnings } = importPathScript(SAMPLE_TEXT);

    expect(parsed.points).toHaveLength(5);
    expect(path.nodes).toHaveLength(5);
    path.nodes.forEach((node, index) => {
      const frame = parsed.points[index]!;
      expect(Math.abs(node.x - frame.x)).toBeLessThanOrEqual(1e-2);
      expect(Math.abs(node.y - frame.y)).toBeLessThanOrEqual(1e-2);
      expect(Math.abs(node.z - frame.z)).toBeLessThanOrEqual(1e-2);
      expect(node.targetState).toBe(0);
      expect(node.roll).toBe(0);
      expect(node.rollAux).toBe(0);
    });

    // The median frame spacing is 31.47 m = 3147 cm: the sampling filter only
    // keeps a frame ≥ speed/100 m from the previous one, so this over-estimates
    // a finer speed by about half a filter step.
    const settings = pathSettings(path);
    expect(settings.speed).toBe(3147);
    expect(settings.spline).toBe(1);
    expect(settings.type).toBe(2);
    expect(settings.closed).toBe(0);
    expect(settings.closedRuntime).toBe(0);
    expect(settings.avoid).toBe(0);
    expect(settings.zoom).toBe(1);
    expect(path.nodes.every((node) => node.speed === 3147)).toBe(true);

    expect(warnings.join(' ')).toMatch(/one node per frame/);
    expect(warnings.join(' ')).toMatch(/a path is a spline/);
    expect(warnings.join(' ')).toMatch(
      /Settings set to B-spline, air, avoid-terrain off and an open loop/,
    );
    expect(warnings.join(' ')).toMatch(/the script has no target or roll columns/);
    expect(warnings.join(' ')).toMatch(/Speed estimated/);
  });

  it('honours an explicit speed', () => {
    const { path, warnings } = importPathScript(SAMPLE_TEXT, { speed: 3000 });
    expect(pathSettings(path).speed).toBe(3000);
    expect(path.nodes.every((node) => node.speed === 3000)).toBe(true);
    expect(warnings.join(' ')).not.toMatch(/Speed estimated/);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('returns an empty path and a warning when there is nothing to import', () => {
    const { path, warnings } = importPathScript('Vista Script File\n');
    expect(path.nodes).toEqual([]);
    expect(warnings.join(' ')).toMatch(/No frame lines/);
  });
});
