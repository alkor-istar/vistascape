// @vitest-environment node
/**
 * M10 step 3: the path in the scene document and its `.V4S` section.
 *
 * Two paths are covered: a plain five-node air path, and one with a look-at
 * target on a node. Import → document → export must reproduce the path
 * section **byte for byte**, and an authored path (targets, rolls, the un-set
 * target state, non-default vehicle settings) must survive the same round trip
 * exactly.
 */
import { describe, expect, it } from 'vitest';

import { MemoryBlobStore } from '@/io/blobStore';
import {
  createDefaultDocument,
  DEFAULT_PATH_SETTINGS_WORDS,
  type PathState,
} from '@/scene/document';
import {
  createPathNode,
  defaultPathNodeSpeed,
  insertPathNode,
  PATH_SETTING,
  PATH_SETTING_OFFSET,
  pathSettings,
  removePathNode,
  setPathClosed,
  setPathSetting,
  setPathSpline,
  updatePathNode,
} from '@/scene/path';
import {
  containerBytesFromDocument,
  documentFromV4s,
  parseContainer,
  parsePathSection,
} from '@/scene/v4s';

import { buildSyntheticScene, gridFrom } from './helpers/legacyScene';

function hexToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1)
    out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The five-node air path every reference scene carries. */
function airPath(): PathState {
  return {
    settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
    nodes: [
      createPathNode(1830, 1800.5, 1176, 3000),
      createPathNode(3630, 3300, 1012.25, 3000),
      createPathNode(5430, 2400, 1334, 3000),
      createPathNode(6330, 1800, 946, 3000),
      createPathNode(6630, 1500, 926, 3000),
    ],
  };
}

describe('typed path helpers', () => {
  it('maps every identified setting to its settings word', () => {
    // Block offset +0x04 is word 0, so word = (offset - 4) / 4.
    for (const [key, offset] of Object.entries(PATH_SETTING_OFFSET)) {
      expect(PATH_SETTING[key as keyof typeof PATH_SETTING]).toBe((offset - 4) / 4);
    }
    expect(PATH_SETTING.spline).toBe(3);
    expect(PATH_SETTING.closed).toBe(4);
    expect(PATH_SETTING.type).toBe(7);
    expect(PATH_SETTING.pitchOn).toBe(9);
    expect(PATH_SETTING.speed).toBe(11);
    expect(PATH_SETTING.bank).toBe(12);
    expect(PATH_SETTING.nodeHeight).toBe(13);
    expect(PATH_SETTING.smooth).toBe(15);
    expect(PATH_SETTING.extraPitch).toBe(16);
    expect(PATH_SETTING.clearance).toBe(17);
    expect(PATH_SETTING.zoom).toBe(18);
  });

  it('reads the raw block as typed settings, with the float zoom', () => {
    const path: PathState = {
      settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
      nodes: [createPathNode(1, 2, 3, 3000)],
    };
    expect(pathSettings(path)).toEqual({
      count: 1,
      avoid: 0,
      closedRuntime: 0,
      spline: 1,
      closed: 0,
      type: 2,
      pitchOn: 1,
      speed: 3000,
      bank: 10,
      nodeHeight: 100,
      smooth: 20,
      extraPitch: 0,
      clearance: 30,
      zoom: 1,
    });
    expect(defaultPathNodeSpeed(path)).toBe(3000);
  });

  it('returns new state from every setter (no mutation)', () => {
    const before: PathState = {
      settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
      nodes: [createPathNode(10, 20, 30, 3000), createPathNode(40, 50, 60, 3000)],
    };
    const snapshot = structuredClone(before);

    const closed = setPathClosed(before, 1);
    expect(closed).not.toBe(before);
    expect(pathSettings(closed).closed).toBe(1);
    expect(pathSettings(closed).closedRuntime).toBe(1);

    const zoomed = setPathSetting(before, 'zoom', 2.5);
    expect(pathSettings(zoomed).zoom).toBe(2.5);
    expect(pm(zoomed, 'spline')).toBe(1);

    const spline = setPathSpline(before, 0);
    expect(pathSettings(spline).spline).toBe(0);

    // Spline 2 is VistaScape's Catmull-Rom extension: the raw word keeps it,
    // while any other non-zero value stays the expected B-spline.
    const catmull = setPathSpline(before, 2);
    expect(pathSettings(catmull).spline).toBe(2);
    expect(pathSettings(setPathSpline(before, 7)).spline).toBe(1);

    const removed = removePathNode(before, 0);
    expect(removed.nodes).toHaveLength(1);
    expect(removed.nodes[0]!.x).toBe(40);

    const inserted = insertPathNode(before, createPathNode(70, 80, 90, 3000), 1);
    expect(inserted.nodes.map((node) => node.x)).toEqual([10, 70, 40]);

    const updated = updatePathNode(before, 1, { roll: 20 });
    expect(updated.nodes[1]!.roll).toBe(20);
    expect(updated.nodes[1]!.x).toBe(40);

    expect(before).toEqual(snapshot);
  });
});

function pm(path: PathState, key: keyof typeof PATH_SETTING): number {
  return path.settingsWords[PATH_SETTING[key]]!;
}

/** Build a scene whose elevation section is a small hill and whose path is `make`. */
async function sceneWithPath(make: (path: PathState) => PathState) {
  const grid = gridFrom(8, 8, (col, row) => row * 40 + col * 5);
  const scene = await buildSyntheticScene({
    grid,
    mutate: (document) => {
      document.path = make(airPath());
    },
  });
  const blobs = new MemoryBlobStore();
  const document = await documentFromV4s(scene.parsed, blobs);
  return { scene, blobs, document };
}

describe('V4S path section round trip', () => {
  it('re-exports a five-node air path byte for byte', async () => {
    const { scene, blobs, document } = await sceneWithPath((path) => path);

    expect(document.path.nodes).toHaveLength(5);
    expect(document.path.settingsWords).toHaveLength(19);
    expect(pathSettings(document.path).speed).toBe(3000);
    expect(pathSettings(document.path).spline).toBe(1);
    expect(pathSettings(document.path).type).toBe(2);
    expect(pathSettings(document.path).zoom).toBe(1);

    const exported = parseContainer(await containerBytesFromDocument(document, blobs));
    expect(exported.meta.path_raw).toBe(scene.parsed.meta.path_raw);

    const reread = parsePathSection(hexToBytes(exported.meta.path_raw!));
    expect(reread).toEqual(document.path);
  });

  it('re-exports a target on a node byte for byte', async () => {
    const { scene, blobs, document } = await sceneWithPath((path) =>
      updatePathNode(path, 2, {
        targetState: 1,
        targetX: 5000,
        targetY: 5000,
        targetZ: 800,
      }),
    );

    expect(document.path.nodes[2]!.targetState).toBe(1);
    expect(document.path.nodes[2]!.targetX).toBe(5000);

    const exported = parseContainer(await containerBytesFromDocument(document, blobs));
    expect(exported.meta.path_raw).toBe(scene.parsed.meta.path_raw);
  });

  it('preserves uninitialised target fields of a GUI-made path', async () => {
    // A path placed on the topo map never used Set target, so the target xyz
    // holds whatever the node slots contained. The export must write the same
    // words back rather than zeroing them.
    const junk = { targetState: 0, targetX: 114300, targetY: -106800, targetZ: 211 };
    const { scene, blobs, document } = await sceneWithPath((path) => ({
      settingsWords: path.settingsWords,
      nodes: path.nodes.map((node) => ({ ...node, ...junk, rollAux: 0 })),
    }));

    expect(document.path.nodes).toHaveLength(5);
    for (const node of document.path.nodes) {
      expect(node.targetState).toBe(0);
      expect(node.targetX).toBe(114300);
      expect(node.targetY).toBe(-106800);
      expect(node.targetZ).toBe(211);
      expect(node.rollAux).toBe(0);
    }

    const exported = parseContainer(await containerBytesFromDocument(document, blobs));
    expect(exported.meta.path_raw).toBe(scene.parsed.meta.path_raw);
    expect(parsePathSection(hexToBytes(exported.meta.path_raw!))).toEqual(document.path);
  });

  it('round-trips an authored path with targets, rolls and non-default settings', async () => {
    const blobs = new MemoryBlobStore();
    const document = createDefaultDocument();

    let path: PathState = {
      settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS],
      nodes: [
        createPathNode(1830, 1800.5, 1176, 1500),
        createPathNode(3630, 3300, 1012.25, 1500),
        createPathNode(5430, 2400, 1334, 1500),
        createPathNode(6330, 1800, 946, 1500),
      ],
    };
    path = setPathClosed(path, 1);
    path = setPathSpline(path, 0);
    path = setPathSetting(path, 'type', 3);
    path = setPathSetting(path, 'pitchOn', 0);
    path = setPathSetting(path, 'avoid', 1);
    path = setPathSetting(path, 'speed', 1500);
    path = setPathSetting(path, 'bank', -2);
    path = setPathSetting(path, 'nodeHeight', 250);
    path = setPathSetting(path, 'smooth', 60);
    path = setPathSetting(path, 'extraPitch', -7);
    path = setPathSetting(path, 'clearance', 55);
    path = setPathSetting(path, 'zoom', 2.5);
    path = updatePathNode(path, 1, {
      targetState: 1,
      targetX: 3330,
      targetY: 5400,
      targetZ: 766,
      roll: 20,
      rollAux: -1,
    });
    // The Un-set tool keeps the target xyz and writes state 2.
    path = updatePathNode(path, 2, {
      targetState: 2,
      targetX: 111,
      targetY: 222,
      targetZ: 333,
      roll: -20,
    });
    document.path = path;

    // No grid: the export writes the path section (and no elevation section).
    const exported = parseContainer(await containerBytesFromDocument(document, blobs));
    const reread = parsePathSection(hexToBytes(exported.meta.path_raw!));
    expect(reread).toEqual(path);

    const settings = pathSettings(reread);
    expect(settings).toMatchObject({
      count: 4,
      closed: 1,
      closedRuntime: 1,
      spline: 0,
      type: 3,
      pitchOn: 0,
      avoid: 1,
      speed: 1500,
      bank: -2,
      nodeHeight: 250,
      smooth: 60,
      extraPitch: -7,
      clearance: 55,
      zoom: 2.5,
    });
    expect(reread.nodes[1]).toMatchObject({
      targetState: 1,
      targetX: 3330,
      targetY: 5400,
      targetZ: 766,
      roll: 20,
      rollAux: -1,
    });
    expect(reread.nodes[2]).toMatchObject({ targetState: 2, roll: -20, targetX: 111 });
  });
});
