/**
 * Typed helpers for the animation path.
 *
 * The document keeps the path the way a `.V4S` stores it
 * ([`PathState`](./document.ts)): the file's 19 settings **dwords** plus the
 * node array. Most settings are written as a whole dword containing a byte or
 * a float, so the document stays byte-exact; this module is the only place
 * that knows which word means what.
 *
 * Word mapping (docs/formats/v4s.md §Path, docs/architecture.md rule 2,
 * and the D8 notes): the block is 0x50 bytes — a node-count dword
 * at +0x00 followed by the 19 dwords at +0x04…+0x4c. `settingsWords[i]` holds
 * the dword at `+0x04 + 4*i`, so a field at block offset `+0x30` is word
 * index `11`. The last word is the only true float (the altitude-display
 * zoom, `1.0` = `0x3f800000`). Everything else is an integer dword even where
 * the value is conceptually a float.
 *
 * Convention: the setters are **pure** — every one returns a new `PathState`
 * and never mutates its input (nodes and the word array are copied). That
 * keeps them usable from Immer recipes (`draft.path = setPathClosed(draft.path, true)`,
 * which Immer handles like any other assignment) and from plain code, and it
 * makes the unit tests trivial. `scene/pathScript.ts` builds on this module.
 */
import {
  DEFAULT_PATH_SETTINGS_WORDS,
  PATH_SPEED_WORD,
  type PathNode,
  type PathState,
} from './document';

/** Dwords in the settings block after the node count (`0x4c / 4`). */
export const PATH_SETTING_WORDS = 19;

/**
 * Block offsets of the identified settings, in bytes from the start of the
 * path section (the document's word index is `(offset - 4) / 4`).
 *
 * The words not listed here (`+0x0c`, `+0x18`, `+0x1c`, `+0x24`, `+0x2c`,
 * `+0x3c`) are written by the presets and the vehicle dialog but have no
 * reader on the evaluation path (D8 §2), so they stay raw.
 */
export const PATH_SETTING_OFFSET = {
  avoid: 0x04,
  closedRuntime: 0x08,
  spline: 0x10,
  closed: 0x14,
  type: 0x20,
  pitchOn: 0x28,
  speed: 0x30,
  bank: 0x34,
  nodeHeight: 0x38,
  smooth: 0x40,
  extraPitch: 0x44,
  clearance: 0x48,
  zoom: 0x4c,
} as const;

/** The identified setting names, in block order. */
export type PathSettingKey = keyof typeof PATH_SETTING_OFFSET;

/**
 * `settingsWords` index of every identified setting. `spline` is word 3, for
 * example, because the block offset is `+0x10` and word 0 starts at `+0x04`.
 */
export const PATH_SETTING: Readonly<Record<PathSettingKey, number>> = Object.fromEntries(
  Object.entries(PATH_SETTING_OFFSET).map(([key, offset]) => [key, (offset - 4) / 4]),
) as Record<PathSettingKey, number>;

/**
 * The settings as the kernel's `expandPath` request wants them
 * (`PathSettings` in `kernel/worker.ts`): camelCase JSON, no raw words.
 */
export interface PathSettings {
  /** Node count (+0x00). The node array is authoritative; informational. */
  count: number;
  /** "Avoid terrain" for air paths (+0x04); no UI control. */
  avoid: number;
  /** Runtime copy of the closed flag (+0x08), refreshed on every regeneration. */
  closedRuntime: number;
  /** 0 = Bezier, 1 = uniform cubic B-spline (the default), 2 = Catmull-Rom. */
  spline: number;
  /** Closed loop (+0x14). */
  closed: number;
  /** 2 = air (the default), 3 = ground vehicle (+0x20). */
  type: number;
  /** Pitch on (+0x28). */
  pitchOn: number;
  /** Global speed, **cm per frame** (+0x30). */
  speed: number;
  /** Bank coefficient (+0x34). */
  bank: number;
  /** Air-vehicle node height (+0x38); no reader on the evaluation path. */
  nodeHeight: number;
  /** Smoothness (+0x40). */
  smooth: number;
  /** Extra pitch in degrees (+0x44). */
  extraPitch: number;
  /** Ground clearance in metres (+0x48). */
  clearance: number;
  /** Altitude-display zoom (+0x4c, a float32 word). */
  zoom: number;
}

/** The renderer's startup block, read back as typed settings (the Jet preset). */
export const DEFAULT_PATH_SETTINGS: Readonly<PathSettings> = {
  count: 0,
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
};

const FLOAT_VIEW = new DataView(new ArrayBuffer(4));

/** The float32 a word holds (`zoom` is stored as its bit pattern). */
export function wordAsFloat(word: number): number {
  FLOAT_VIEW.setInt32(0, word | 0, true);
  return FLOAT_VIEW.getFloat32(0, true);
}

/** The word that stores a float32 (`Math.fround` then its bit pattern). */
export function floatAsWord(value: number): number {
  FLOAT_VIEW.setFloat32(0, Math.fround(value), true);
  return FLOAT_VIEW.getInt32(0, true);
}

/** The dword at `key`, falling back to the compiled-in default. */
export function pathSettingWord(path: PathState, key: PathSettingKey): number {
  const index = PATH_SETTING[key];
  const word = path.settingsWords[index];
  return Number.isFinite(word) ? (word as number) : defaultWords()[index]!;
}

function defaultWords(): readonly number[] {
  return DEFAULT_PATH_SETTINGS_WORDS;
}

/** The typed value of one setting. */
export function pathSetting(path: PathState, key: PathSettingKey): number {
  const word = pathSettingWord(path, key);
  return key === 'zoom' ? wordAsFloat(word) : word;
}

/**
 * The whole settings block as the kernel request shape. `count` comes from the
 * node array: the stored count dword is derived on save, and the document's
 * array is the authority (docs/formats/v4s.md §Path).
 */
export function pathSettings(path: PathState): PathSettings {
  return {
    count: path.nodes.length,
    avoid: pathSetting(path, 'avoid'),
    closedRuntime: pathSetting(path, 'closedRuntime'),
    spline: pathSetting(path, 'spline'),
    closed: pathSetting(path, 'closed'),
    type: pathSetting(path, 'type'),
    pitchOn: pathSetting(path, 'pitchOn'),
    speed: pathSetting(path, 'speed'),
    bank: pathSetting(path, 'bank'),
    nodeHeight: pathSetting(path, 'nodeHeight'),
    smooth: pathSetting(path, 'smooth'),
    extraPitch: pathSetting(path, 'extraPitch'),
    clearance: pathSetting(path, 'clearance'),
    zoom: pathSetting(path, 'zoom'),
  };
}

/** Copies of the nodes, in the kernel's `PathNode` request shape. */
export function pathNodes(path: PathState): PathNode[] {
  return path.nodes.map((node) => ({
    x: node.x,
    y: node.y,
    z: node.z,
    targetX: node.targetX,
    targetY: node.targetY,
    targetZ: node.targetZ,
    speed: node.speed,
    targetState: node.targetState,
    roll: node.roll,
    rollAux: node.rollAux,
  }));
}

/** The 19 words, padded with the defaults when a document is short. */
function wordsOf(path: PathState): number[] {
  const words = [...defaultWords()];
  path.settingsWords.forEach((word, index) => {
    if (index < PATH_SETTING_WORDS && Number.isFinite(word)) words[index] = word;
  });
  return words;
}

/** A new path state with `words`' words and the same nodes (copied). */
function withWords(path: PathState, words: number[]): PathState {
  return { settingsWords: words, nodes: path.nodes.map((node) => ({ ...node })) };
}

/**
 * Set one identified setting. Integer settings are truncated like the
 * expected `(int)` casts; `zoom` is stored as a float32 word. The startup
 * speed setter floors the speed at 100 but the Speed *field*
 * accepts any value ≥ 1 (G2) — the document does not clamp, so the caller
 * decides.
 */
export function setPathSetting(path: PathState, key: PathSettingKey, value: number): PathState {
  const words = wordsOf(path);
  const index = PATH_SETTING[key];
  const word = key === 'zoom' ? floatAsWord(value) : Number.isFinite(value) ? Math.trunc(value) : 0;
  words[index] = word;
  return withWords(path, words);
}

/** Set several settings at once (one new state, one undo step). */
export function setPathSettings(
  path: PathState,
  values: Partial<Record<PathSettingKey, number>>,
): PathState {
  let next = path;
  for (const [key, value] of Object.entries(values) as [PathSettingKey, number][]) {
    next = setPathSetting(next, key, value);
  }
  return next === path ? withWords(path, wordsOf(path)) : next;
}

/**
 * Toggle the closed loop. The renderer also refreshes the runtime copy at
 * +0x08 on every regeneration (D8 §2), so both words move together.
 */
export function setPathClosed(path: PathState, closed: number): PathState {
  const words = wordsOf(path);
  words[PATH_SETTING.closed] = closed ? 1 : 0;
  words[PATH_SETTING.closedRuntime] = closed ? 1 : 0;
  return withWords(path, words);
}

/**
 * The spline type: 1 = B-spline (default), 0 = Bezier, 2 = Catmull-Rom.
 *
 * 2 is VistaScape's through-the-nodes extension (docs/architecture.md §5).
 * It is preserved in the document, but a `.V4S` saved with it loads as a
 * B-spline in the renderer (which reads every non-zero value as B-spline).
 * Any other value keeps that meaning: B-spline.
 */
export function setPathSpline(path: PathState, spline: number): PathState {
  return setPathSetting(path, 'spline', spline === 0 || spline === 2 ? spline : 1);
}

/** Replace the node list (copied). */
export function setPathNodes(path: PathState, nodes: readonly PathNode[]): PathState {
  return { settingsWords: wordsOf(path), nodes: nodes.map((node) => ({ ...node })) };
}

/** Overwrite one node; out-of-range indices leave the path unchanged. */
export function updatePathNode(
  path: PathState,
  index: number,
  patch: Partial<PathNode>,
): PathState {
  if (index < 0 || index >= path.nodes.length) return withWords(path, wordsOf(path));
  const nodes = path.nodes.map((node, at) => (at === index ? { ...node, ...patch } : { ...node }));
  return { settingsWords: wordsOf(path), nodes };
}

/** Insert a node at `index` (default: append). */
export function insertPathNode(
  path: PathState,
  node: PathNode,
  index = path.nodes.length,
): PathState {
  const nodes = path.nodes.map((entry) => ({ ...entry }));
  const at = Math.max(0, Math.min(Math.trunc(index), nodes.length));
  nodes.splice(at, 0, { ...node });
  return { settingsWords: wordsOf(path), nodes };
}

/** Remove the node at `index`; out-of-range indices leave the path unchanged. */
export function removePathNode(path: PathState, index: number): PathState {
  if (index < 0 || index >= path.nodes.length) return withWords(path, wordsOf(path));
  const nodes = path.nodes.filter((_, at) => at !== index).map((node) => ({ ...node }));
  return { settingsWords: wordsOf(path), nodes };
}

/**
 * A new node: position and per-node speed, no target (state 0, xyz 0), no
 * roll. The renderer leaves the target xyz uninitialised when no target was
 * ever set (G2); an authored node has no stale values to inherit, so zero is
 * both clean and harmless (`targetState` 0 means they are ignored).
 */
export function createPathNode(x: number, y: number, z: number, speed: number): PathNode {
  return {
    x,
    y,
    z,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    speed,
    targetState: 0,
    roll: 0,
    rollAux: 0,
  };
}

/**
 * The speed a new node starts with: the global speed (the renderer copies the
 * Speed global into every node at creation). A document without a usable
 * speed word falls back to the startup speed.
 */
export function defaultPathNodeSpeed(path: PathState): number {
  const word = path.settingsWords[PATH_SPEED_WORD];
  return Number.isFinite(word) && (word as number) > 0
    ? (word as number)
    : DEFAULT_PATH_SETTINGS.speed;
}
