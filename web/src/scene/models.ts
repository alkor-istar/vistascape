/**
 * Bundled glTF models (`public/objects/*.glb`, listed in `modelManifest.json`).
 *
 * A model is placed like a house (`SceneObject.type = 'model:<id>'`) but is
 * port-only: no colour-map code, no kernel work. This module owns
 *
 *  - the catalogue (`MODEL_CATALOG`, for the Placement select),
 *  - a small static-GLB reader (`parseGlb`: node transforms flattened, the
 *    base-colour material and texture kept, Y-up converted to the scene's
 *    Z-up) and
 *  - the lazy loader (`getModel`): a model is fetched and decoded only when a
 *    scene first needs it, then cached; `modelsVersion` bumps whenever one
 *    arrives so the preview redraws.
 *
 * Not supported (the bundled files do not use them): skins, animations, morph
 * targets, Draco/meshopt, sparse accessors, external buffers.
 */
import manifest from './modelManifest.json';
import { isModelType, modelIdOf, type SceneDocument, type SceneObject } from './document';

export interface ModelCatalogEntry {
  id: string;
  label: string;
  file: string;
  bytes: number;
}

export const MODEL_CATALOG: readonly ModelCatalogEntry[] = manifest;

/** The `SceneObject.type` that places a catalogue model. */
export function modelObjectType(id: string): SceneObject['type'] {
  return `model:${id}`;
}

/** The catalogue entry of a model id, or undefined for an unknown id. */
export function modelEntry(id: string): ModelCatalogEntry | undefined {
  return MODEL_CATALOG.find((entry) => entry.id === id);
}

/** The model size normalisation: the largest extent of a model at scale 1, metres. */
export const MODEL_BASE_SIZE = 20;
/** The per-object size multiplier's limits. */
export const MIN_MODEL_SCALE = 0.05;
export const MAX_MODEL_SCALE = 50;

/** Clamp a size multiplier (non-finite → 1). */
export function clampModelScale(scale: number | undefined): number {
  if (scale === undefined || !Number.isFinite(scale)) return 1;
  return Math.max(MIN_MODEL_SCALE, Math.min(MAX_MODEL_SCALE, scale));
}

/** The ids of the models a document places (deduplicated). */
export function modelIdsIn(document: Pick<SceneDocument, 'objects'>): string[] {
  const ids = new Set<string>();
  for (const object of document.objects) {
    if (isModelType(object.type)) ids.add(modelIdOf(object.type));
  }
  return [...ids];
}

// --- GLB parsing ----------------------------------------------------------------

/** One drawable: interleaved `x y z nx ny nz u v` vertices in the model's local frame. */
export interface ModelPrimitive {
  vertices: Float32Array;
  indices: Uint32Array;
  /** `baseColorFactor` (linear RGBA). */
  color: [number, number, number, number];
  /** The base-colour image, undecoded; null = untextured. */
  image: { mime: string; bytes: Uint8Array } | null;
  doubleSided: boolean;
  alphaMask: boolean;
  alphaCutoff: number;
}

export interface ParsedModel {
  primitives: ModelPrimitive[];
  /**
   * The local frame is Z-up, centred on the footprint with the lowest point at
   * z = 0 and scaled so the largest extent is `MODEL_BASE_SIZE` metres.
   */
  radius: number;
  /** Bounding-box half-extents after normalisation, metres. */
  halfSize: [number, number, number];
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

interface GltfJson {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: {
    mesh?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
  }[];
  meshes?: { primitives: GltfPrimitive[] }[];
  accessors?: {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
    sparse?: unknown;
  }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
  materials?: {
    doubleSided?: boolean;
    alphaMode?: string;
    alphaCutoff?: number;
    pbrMetallicRoughness?: {
      baseColorFactor?: number[];
      baseColorTexture?: { index: number };
    };
  }[];
  textures?: { source?: number }[];
  images?: { bufferView?: number; mimeType?: string }[];
  extensionsRequired?: string[];
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

type Mat4 = Float64Array;

function identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

/** `a · b` for column-major matrices. */
function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row]! * b[col * 4 + k]!;
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function nodeMatrix(node: NonNullable<GltfJson['nodes']>[number]): Mat4 {
  if (node.matrix && node.matrix.length === 16) return Float64Array.from(node.matrix);
  const [tx = 0, ty = 0, tz = 0] = node.translation ?? [];
  const [qx = 0, qy = 0, qz = 0, qw = 1] = node.rotation ?? [];
  const [sx = 1, sy = 1, sz = 1] = node.scale ?? [];
  const m = identity();
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  m[0] = (1 - 2 * (yy + zz)) * sx;
  m[1] = 2 * (qx * qy + qz * qw) * sx;
  m[2] = 2 * (qx * qz - qy * qw) * sx;
  m[4] = 2 * (qx * qy - qz * qw) * sy;
  m[5] = (1 - 2 * (xx + zz)) * sy;
  m[6] = 2 * (qy * qz + qx * qw) * sy;
  m[8] = 2 * (qx * qz + qy * qw) * sz;
  m[9] = 2 * (qy * qz - qx * qw) * sz;
  m[10] = (1 - 2 * (xx + yy)) * sz;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  return m;
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

/** Read an accessor as float32 (`components` per element) or uint32 for indices. */
function readAccessor(
  json: GltfJson,
  bin: Uint8Array,
  index: number,
): { data: Float32Array; components: number } {
  const accessor = json.accessors?.[index];
  if (!accessor) throw new Error(`glTF accessor ${index} is missing`);
  if (accessor.sparse) throw new Error('sparse glTF accessors are not supported');
  const components = COMPONENTS[accessor.type];
  if (!components) throw new Error(`glTF accessor type ${accessor.type} is not supported`);
  const out = new Float32Array(accessor.count * components);
  if (accessor.bufferView === undefined) return { data: out, components };
  const view = json.bufferViews?.[accessor.bufferView];
  if (!view) throw new Error(`glTF bufferView ${accessor.bufferView} is missing`);
  const size = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[accessor.componentType];
  if (!size) throw new Error(`glTF component type ${accessor.componentType} is not supported`);
  const stride = view.byteStride ?? size * components;
  const base = bin.byteOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const dv = new DataView(bin.buffer, 0, bin.buffer.byteLength);
  for (let i = 0; i < accessor.count; i += 1) {
    for (let c = 0; c < components; c += 1) {
      const at = base + i * stride + c * size;
      let value: number;
      switch (accessor.componentType) {
        case 5126:
          value = dv.getFloat32(at, true);
          break;
        case 5125:
          value = dv.getUint32(at, true);
          break;
        case 5123:
          value = dv.getUint16(at, true);
          if (accessor.normalized) value /= 65535;
          break;
        case 5122:
          value = dv.getInt16(at, true);
          if (accessor.normalized) value = Math.max(value / 32767, -1);
          break;
        case 5121:
          value = dv.getUint8(at);
          if (accessor.normalized) value /= 255;
          break;
        default:
          value = dv.getInt8(at);
          if (accessor.normalized) value = Math.max(value / 127, -1);
      }
      out[i * components + c] = value;
    }
  }
  return { data: out, components };
}

/** Parse a binary glTF into drawable primitives in the scene's Z-up frame. */
export function parseGlb(buffer: ArrayBuffer): ParsedModel {
  const view = new DataView(buffer);
  if (buffer.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error('not a binary glTF (.glb) file');
  }
  let json: GltfJson | null = null;
  let bin: Uint8Array | null = null;
  for (let at = 12; at + 8 <= buffer.byteLength;) {
    const length = view.getUint32(at, true);
    const type = view.getUint32(at + 4, true);
    const start = at + 8;
    if (type === CHUNK_JSON) {
      json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)));
    } else if (type === CHUNK_BIN && bin === null) {
      bin = new Uint8Array(buffer, start, length);
    }
    at = start + ((length + 3) & ~3);
  }
  if (!json) throw new Error('glTF has no JSON chunk');
  const unsupported = (json.extensionsRequired ?? []).filter(
    (name) => !['KHR_materials_specular', 'KHR_materials_ior'].includes(name),
  );
  if (unsupported.length > 0) {
    throw new Error(`glTF requires unsupported extensions: ${unsupported.join(', ')}`);
  }
  const binary = bin ?? new Uint8Array(0);

  const primitives: ModelPrimitive[] = [];
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

  const visit = (nodeIndex: number, parent: Mat4, depth: number): void => {
    const node = json!.nodes?.[nodeIndex];
    if (!node || depth > 64) return;
    const world = multiply(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      for (const primitive of json!.meshes?.[node.mesh]?.primitives ?? []) {
        const built = buildPrimitive(json!, binary, primitive, world, bounds);
        if (built) primitives.push(built);
      }
    }
    for (const child of node.children ?? []) visit(child, world, depth + 1);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  for (const root of scene?.nodes ?? json.nodes?.map((_, i) => i) ?? []) {
    visit(root, identity(), 0);
  }
  if (primitives.length === 0) throw new Error('glTF contains no triangle meshes');

  // Normalise: footprint-centred, resting on z = 0, largest extent MODEL_BASE_SIZE.
  const extent = [0, 1, 2].map((axis) => bounds.max[axis]! - bounds.min[axis]!);
  const largest = Math.max(...extent, 1e-9);
  const k = MODEL_BASE_SIZE / largest;
  const centre = [(bounds.min[0]! + bounds.max[0]!) / 2, (bounds.min[1]! + bounds.max[1]!) / 2];
  let radius = 0;
  for (const primitive of primitives) {
    const v = primitive.vertices;
    for (let i = 0; i < v.length; i += 8) {
      v[i] = (v[i]! - centre[0]!) * k;
      v[i + 1] = (v[i + 1]! - centre[1]!) * k;
      v[i + 2] = (v[i + 2]! - bounds.min[2]!) * k;
      radius = Math.max(radius, Math.hypot(v[i]!, v[i + 1]!, v[i + 2]!));
    }
  }
  return {
    primitives,
    radius,
    halfSize: [(extent[0]! * k) / 2, (extent[1]! * k) / 2, extent[2]! * k],
  };
}

/** glTF Y-up → scene Z-up: `(x, y, z) → (x, −z, y)`. */
function toZUp(x: number, y: number, z: number): [number, number, number] {
  return [x, -z, y];
}

function buildPrimitive(
  json: GltfJson,
  bin: Uint8Array,
  primitive: GltfPrimitive,
  world: Mat4,
  bounds: { min: number[]; max: number[] },
): ModelPrimitive | null {
  if ((primitive.mode ?? 4) !== 4) return null;
  const positionIndex = primitive.attributes.POSITION;
  if (positionIndex === undefined) return null;
  const positions = readAccessor(json, bin, positionIndex).data;
  const normalIndex = primitive.attributes.NORMAL;
  const normals = normalIndex === undefined ? null : readAccessor(json, bin, normalIndex).data;
  const uvIndex = primitive.attributes.TEXCOORD_0;
  const uvs = uvIndex === undefined ? null : readAccessor(json, bin, uvIndex).data;
  const count = positions.length / 3;
  const vertices = new Float32Array(count * 8);
  // Normals use the matrix's inverse transpose; nodes here are rigid or
  // uniformly scaled in practice, so the upper 3×3 plus a renormalise is enough.
  for (let i = 0; i < count; i += 1) {
    const x = positions[i * 3]!;
    const y = positions[i * 3 + 1]!;
    const z = positions[i * 3 + 2]!;
    const wx = world[0]! * x + world[4]! * y + world[8]! * z + world[12]!;
    const wy = world[1]! * x + world[5]! * y + world[9]! * z + world[13]!;
    const wz = world[2]! * x + world[6]! * y + world[10]! * z + world[14]!;
    const [px, py, pz] = toZUp(wx, wy, wz);
    vertices[i * 8] = px;
    vertices[i * 8 + 1] = py;
    vertices[i * 8 + 2] = pz;
    if (normals) {
      const nx = normals[i * 3]!;
      const ny = normals[i * 3 + 1]!;
      const nz = normals[i * 3 + 2]!;
      const wnx = world[0]! * nx + world[4]! * ny + world[8]! * nz;
      const wny = world[1]! * nx + world[5]! * ny + world[9]! * nz;
      const wnz = world[2]! * nx + world[6]! * ny + world[10]! * nz;
      const [qx, qy, qz] = toZUp(wnx, wny, wnz);
      const length = Math.hypot(qx, qy, qz) || 1;
      vertices[i * 8 + 3] = qx / length;
      vertices[i * 8 + 4] = qy / length;
      vertices[i * 8 + 5] = qz / length;
    } else {
      vertices[i * 8 + 5] = 1;
    }
    if (uvs) {
      vertices[i * 8 + 6] = uvs[i * 2]!;
      vertices[i * 8 + 7] = uvs[i * 2 + 1]!;
    }
    for (let axis = 0; axis < 3; axis += 1) {
      const value = vertices[i * 8 + axis]!;
      if (value < bounds.min[axis]!) bounds.min[axis] = value;
      if (value > bounds.max[axis]!) bounds.max[axis] = value;
    }
  }
  let indices: Uint32Array;
  if (primitive.indices !== undefined) {
    indices = Uint32Array.from(readAccessor(json, bin, primitive.indices).data);
  } else {
    indices = Uint32Array.from({ length: count - (count % 3) }, (_, i) => i);
  }

  const material =
    primitive.material === undefined ? undefined : json.materials?.[primitive.material];
  const pbr = material?.pbrMetallicRoughness;
  const factor = pbr?.baseColorFactor ?? [1, 1, 1, 1];
  const textureIndex = pbr?.baseColorTexture?.index;
  const source = textureIndex === undefined ? undefined : json.textures?.[textureIndex]?.source;
  const imageDef = source === undefined ? undefined : json.images?.[source];
  let image: ModelPrimitive['image'] = null;
  if (imageDef?.bufferView !== undefined) {
    const bv = json.bufferViews?.[imageDef.bufferView];
    if (bv) {
      const start = bin.byteOffset + (bv.byteOffset ?? 0);
      image = {
        mime: imageDef.mimeType ?? 'image/png',
        bytes: new Uint8Array(bin.buffer.slice(start, start + bv.byteLength)),
      };
    }
  }
  return {
    vertices,
    indices,
    color: [factor[0] ?? 1, factor[1] ?? 1, factor[2] ?? 1, factor[3] ?? 1],
    image,
    doubleSided: material?.doubleSided ?? false,
    alphaMask: material?.alphaMode === 'MASK',
    alphaCutoff: material?.alphaCutoff ?? 0.5,
  };
}

// --- lazy loading ---------------------------------------------------------------

/** A model ready to upload: geometry plus decoded base-colour images. */
export interface LoadedModel {
  id: string;
  parsed: ParsedModel;
  /** One entry per primitive, aligned with `parsed.primitives`. */
  images: (ImageBitmap | null)[];
}

type ModelSlot =
  | { status: 'loading' }
  | { status: 'ready'; model: LoadedModel }
  | { status: 'error'; message: string };

const slots = new Map<string, ModelSlot>();
const listeners = new Set<() => void>();
let version = 0;

/** Bumps whenever a model finishes loading (or fails). */
export function modelsVersion(): number {
  return version;
}

/** Be told when a model arrives. Returns the unsubscribe. */
export function subscribeModels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function settle(id: string, slot: ModelSlot): void {
  slots.set(id, slot);
  version += 1;
  for (const listener of listeners) listener();
}

/** The base URL the bundled models are served from. */
function modelUrl(file: string): string {
  const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}objects/${file}`;
}

async function decodeImage(image: {
  mime: string;
  bytes: Uint8Array;
}): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    return await createImageBitmap(new Blob([image.bytes.slice().buffer], { type: image.mime }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
  } catch {
    return null;
  }
}

/** Fetch, parse and decode a catalogue model. Rejects for unknown ids. */
export async function loadModel(id: string): Promise<LoadedModel> {
  const existing = slots.get(id);
  if (existing?.status === 'ready') return existing.model;
  const entry = modelEntry(id);
  if (!entry) throw new Error(`unknown model "${id}"`);
  const response = await fetch(modelUrl(entry.file));
  if (!response.ok) throw new Error(`model ${entry.file}: HTTP ${response.status}`);
  const parsed = parseGlb(await response.arrayBuffer());
  const images = await Promise.all(
    parsed.primitives.map((primitive) => (primitive.image ? decodeImage(primitive.image) : null)),
  );
  // The encoded bytes are no longer needed once decoded.
  for (const primitive of parsed.primitives) primitive.image = null;
  return { id, parsed, images };
}

/**
 * The loaded model, or null while it loads (the first call starts the fetch;
 * `subscribeModels` fires when it lands). A failed model stays null.
 */
export function getModel(id: string): LoadedModel | null {
  const slot = slots.get(id);
  if (slot?.status === 'ready') return slot.model;
  if (slot) return null;
  if (!modelEntry(id)) return null;
  slots.set(id, { status: 'loading' });
  loadModel(id).then(
    (model) => settle(id, { status: 'ready', model }),
    (error: unknown) => {
      console.warn(`model "${id}" failed to load`, error);
      settle(id, { status: 'error', message: String(error) });
    },
  );
  return null;
}

/**
 * Load every model a document places and resolve when all are settled — the
 * final render awaits this so a frame never misses a model still downloading.
 */
export async function preloadModels(document: Pick<SceneDocument, 'objects'>): Promise<void> {
  await Promise.all(
    modelIdsIn(document).map(async (id) => {
      if (getModel(id)) return;
      for (let i = 0; i < 600 && slots.get(id)?.status === 'loading'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }),
  );
}

/** Test hook: drop the cache. */
export function resetModelCache(): void {
  slots.clear();
  version = 0;
}
