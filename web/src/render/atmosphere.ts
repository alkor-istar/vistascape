/**
 * The atmosphere model: the haze formula, the colour evaluator, and the
 * per-vertex geometry + colours of the sky dome, the horizon plane, the star
 * field and the sun/moon discs (docs/architecture.md rules 2–6).
 *
 * The renderer has no z-buffer and shades these passes per *vertex* (Gouraud),
 * so the colours are computed here in integer arithmetic and uploaded as a
 * vertex colour attribute — the same numbers the renderer's evaluator
 *  produces. The terrain keeps its per-fragment evaluator
 * (`shaders/terrain.ts`); the H formula is duplicated there in GLSL, so keep
 * the two in step.
 */
import { aerialChannel, type AerialInputs } from './aerial';
import { dot, normalize, type CameraFrame, type Vec3 } from './camera';
import type { Rgb } from './lighting';
import { catalogueStarField } from './starCatalogue';

/** The per-frame inputs every atmosphere pass shares. */
export interface AtmosphereInputs {
  camera: Vec3;
  /** Working-area elevation minimum, the haze altitude base. */
  minElevation: number;
  /** Working-area elevation maximum, the cloud haze height. */
  maxElevation: number;
  /** Haze density. */
  hazeDensity: number;
  /** Unit vector toward the sun. */
  sunDir: Vec3;
  /** The contrast-split sun and ambient coefficients. */
  sun: Rgb;
  ambient: Rgb;
  /** Haze colour (slot 0x1a) lit like a material, and the sky-haze one (0x19). */
  hazeLit: Rgb;
  skyHazeLit: Rgb;
  /** Exposure gain ( tail). */
  gain: number;
  /** The reference shade of a flat plane ( / ). */
  reference: number;
  /** The Image ▶ Phong hilites switch. */
  phong: boolean;
  /** The Image ▶ Antialiasing switch. */
  antialiasing: boolean;
  /** Image size, for the disc tessellation and the cloud detail metric. */
  imageSize: [number, number];
  /** The camera frame (forward/right/up), for the cloud culling. */
  frame: CameraFrame;
  /** The lens factor F (1/tan(FOV/2)). */
  factor: number;
  /**
   * True when the Enhanced aerial-perspective feature is on: the evaluator
   * replaces the Classic haze mix with the `render/aerial.ts` model.
   */
  aerialPerspective: boolean;
  /**
   * True when the Enhanced star catalogue replaces the procedural star table.
   * False keeps `starField` on the kernel's `star_map` bytes exactly.
   */
  starCatalogue: boolean;
  /**
   * True when the Enhanced physical sky draws this frame: the dome takes the
   * model's radiance in the shader and the horizon plane its aerial
   * perspective, so the CPU horizon colours are evaluated without haze.
   */
  physicalSky?: boolean;
}

/** One colour slot as the atmosphere passes need it. */
export interface SlotColour {
  rgb: Rgb;
  phongIntensity: number;
  phongSharpness: number;
}

/** A vertex-coloured mesh ready for the GPU. */
export interface ColourMesh {
  positions: Float32Array;
  colours: Float32Array;
  /** Triangle indices; absent means a non-indexed triangle soup. */
  indices?: Uint32Array;
  triangles: number;
}

const DEG = Math.PI / 180;

// --- Rule 2: haze ------------------------------------------------------------

/**
 * : the pre-weight haze factor `H` at a world point.
 *
 * `H = ((1000 - alt)/1250 + 0.2) · d² · 10 / (|cam_z - z| + 2500)`, with
 * `alt = clamp((cam_z + z)/2 - min_elevation, 0, 1000)` and `H` capped at 1e7.
 * Haze density only scales the mix; the shape is fixed. Zero density parks H
 * at 0 (the renderer's early-out).
 */
export function hazeH(camera: Vec3, point: Vec3, minElevation: number, density: number): number {
  if (density === 0) return 0;
  const dx = camera[0] - point[0];
  const dy = camera[1] - point[1];
  const dz = camera[2] - point[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  let altitude = (camera[2] + point[2]) / 2 - minElevation;
  altitude = Math.min(1000, Math.max(0, altitude));
  const h = (((1000 - altitude) / 1250 + 0.2) * d2 * 10) / (Math.abs(dz) + 2500);
  return Math.min(h, 1e7);
}

/** : `haze_w = ftol(density · H / 131072)`. */
export function hazeWeight(density: number, h: number): number {
  return Math.trunc((density * h) / 131072);
}

/**
 * The Enhanced aerial-perspective inputs for one point, or `undefined` when
 * the feature is off (so the Classic haze arm runs unchanged). `hazeColour` is
 * the lit slot the pass uses: the haze slot (0x1a) on the horizon, the sky-haze
 * slot (0x19) on the dome and discs.
 */
function aerialFor(
  inputs: AtmosphereInputs,
  point: Vec3,
  hazeColour: Rgb,
): AerialInputs | undefined {
  if (!inputs.aerialPerspective) return undefined;
  return {
    camera: inputs.camera,
    point,
    density: inputs.hazeDensity,
    hazeColour,
    sunDir: inputs.sunDir,
    sun: inputs.sun,
    ambient: inputs.ambient,
    baseAltitude: inputs.minElevation,
  };
}

// --- Rule 2: the evaluator ---------------------------------------------------

/**
 * : material colour → lit colour.
 *
 * `ambient = (m·amb)>>8`, `diffuse = (((m·shade)>>8)·sun)/256`,
 * `spec = sun·spec_i·spec_s/65536`, then the haze mix
 * `(v·256 + hazelit·w)/(w+256)` and the gain `v·gain/128`, clamped 0..255.
 * All divisions truncate toward zero like the renderer's C.
 *
 * When `aerial` is given (Enhanced), the haze mix is replaced by the
 * exponential-atmosphere blend in `render/aerial.ts` — the same term the
 * shaders compile under `#if AERIAL_PERSPECTIVE` — and `haze`/`hazeColour` are
 * ignored, so haze is never applied twice.
 */
export function evaluate(
  material: Rgb,
  shade: number,
  specIntensity: number,
  specSharp: number,
  haze: number,
  hazeColour: Rgb,
  inputs: Pick<AtmosphereInputs, 'sun' | 'ambient' | 'gain'>,
  aerial?: AerialInputs,
): Rgb {
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const m = material[c]!;
    const ambient = (m * inputs.ambient[c]!) >> 8;
    const diffuse = Math.trunc((((m * shade) >> 8) * inputs.sun[c]!) / 256);
    const spec =
      specIntensity !== 0 ? Math.trunc((inputs.sun[c]! * specIntensity * specSharp) / 65536) : 0;
    let v = ambient + diffuse + spec;
    if (aerial !== undefined) {
      v = aerialChannel(v, c as 0 | 1 | 2, aerial);
    } else if (haze !== 0) {
      v = Math.trunc((v * 256 + hazeColour[c]! * haze) / (haze + 256));
    }
    out[c] = Math.min(255, Math.max(0, Math.trunc((v * inputs.gain) / 128)));
  }
  return out;
}

/** `ftol(pow(max(dot(dir, sun), 0), sharp) · 256)`, the Phong flare term. */
export function flareTerm(dir: Vec3, sunDir: Vec3, sharpness: number): number {
  const d = Math.max(dot(dir, sunDir), 0);
  return Math.trunc(Math.pow(d, sharpness) * 256);
}

/**
 * Two triangles per cell of a `rows × columns` ring grid whose columns wrap
 * around: `(a, b, d)` and `(a, d, c)` with `a`/`b` on one ring, `c`/`d` on the next.
 */
function ringIndices(rows: number, columns: number): Uint32Array {
  const out = new Uint32Array(Math.max(0, rows - 1) * columns * 6);
  let offset = 0;
  for (let row = 0; row + 1 < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      const next = (col + 1) % columns;
      const a = row * columns + col;
      const b = row * columns + next;
      const c = (row + 1) * columns + col;
      const d = (row + 1) * columns + next;
      out.set([a, b, d, a, d, c], offset);
      offset += 6;
    }
  }
  return out;
}

// --- Rule 3: the sky dome ----------------------------------------------------

/** The dome's radius and centre height (, ). */
export const SKY_RADIUS = 600000;
export const SKY_CENTRE_Z = 500000;

/** One dome ring: its polar angle, radius, absolute z and haze weight. */
export interface DomeRing {
  a: number;
  r: number;
  z: number;
  haze: number;
}

/**
 * The dome's rings: polar angle `a` 0,1,2,…° < (Horizon on ? 37 : 180), with
 * `z = R·cos a − Zc` (absolute) and `r = R·sin a` (camera-relative).
 *
 * Haze is sampled **per ring**, at `x = camx + ((r/340000)²)²·170000`,
 * `y = camy`, `z = (camz + ring_z)/10` — so it rises with r⁴ and is constant
 * along a ring.
 */
export function domeRings(inputs: AtmosphereInputs, horizonOn: boolean): DomeRing[] {
  const maxA = horizonOn ? 37 : 180;
  const rings: DomeRing[] = [];
  for (let a = 0; a < maxA; a += 1) {
    const rad = a * DEG;
    const z = SKY_RADIUS * Math.cos(rad) - SKY_CENTRE_Z;
    const r = SKY_RADIUS * Math.sin(rad);
    const ratio = (r / 340000) ** 2;
    const sample: Vec3 = [
      inputs.camera[0] + ratio ** 2 * 170000,
      inputs.camera[1],
      (inputs.camera[2] + z) / 10,
    ];
    const h = hazeH(inputs.camera, sample, inputs.minElevation, inputs.hazeDensity);
    rings.push({ a, r, z, haze: hazeWeight(inputs.hazeDensity, h) });
  }
  return rings;
}

/**
 * The dome mesh: `rings × 72` vertices (longitude −180..<180 step 5°), two
 * triangles per cell. Colours are per vertex: the sky slot through the
 * evaluator at the reference shade, with the sun flare and the ring haze.
 */
export function skyDome(inputs: AtmosphereInputs, sky: SlotColour, horizonOn: boolean): ColourMesh {
  const rings = domeRings(inputs, horizonOn);
  const columns = 72;
  const positions = new Float32Array(rings.length * columns * 3);
  const colours = new Float32Array(rings.length * columns * 3);
  for (let row = 0; row < rings.length; row += 1) {
    const ring = rings[row]!;
    for (let col = 0; col < columns; col += 1) {
      const b = (-180 + col * 5) * DEG;
      const vx = ring.r * Math.cos(b);
      const vy = ring.r * Math.sin(b);
      const index = row * columns + col;
      positions[index * 3] = inputs.camera[0] + vx;
      positions[index * 3 + 1] = inputs.camera[1] + vy;
      positions[index * 3 + 2] = ring.z;
      // The vertex normal is the direction from the camera to the vertex;
      // the dome does not follow the camera in z.
      const normal = normalize([vx, vy, ring.z - inputs.camera[2]]);
      // The dome's flare is NOT gated by the Phong switch:  never
      // reads  (unlike the horizon plane, ), so a loaded
      // Vista scene with the switch off still gets the sun glow — the sky
      // slot's compiled-in default attributes are intensity 100 / sharpness
      // 10 (`the implementation + 0x21*5`).
      const flare = flareTerm(normal, inputs.sunDir, sky.phongSharpness);
      // Enhanced aerial perspective samples the same ring point `domeRings`
      // hazes (r^4 out along x, the ring height /10): the sky's optical depth
      // stays the renderer's distance proxy rather than the 600 km dome's
      // literal radius, which would saturate every ring to one haze colour.
      const ratio = (ring.r / 340000) ** 2;
      // The proxy height is floored at the haze base: the lowest rings
      // would otherwise sample far below it, where the exponential density
      // grows without bound and washes the whole sky to the haze colour.
      const sample: Vec3 = [
        inputs.camera[0] + ratio ** 2 * 170000,
        inputs.camera[1],
        Math.max((inputs.camera[2] + ring.z) / 10, inputs.minElevation),
      ];
      const colour = evaluate(
        sky.rgb,
        inputs.reference,
        sky.phongIntensity,
        flare,
        ring.haze,
        inputs.skyHazeLit,
        inputs,
        aerialFor(inputs, sample, inputs.skyHazeLit),
      );
      colours[index * 3] = colour[0] / 255;
      colours[index * 3 + 1] = colour[1] / 255;
      colours[index * 3 + 2] = colour[2] / 255;
    }
  }
  const indices = ringIndices(rings.length, columns);
  return { positions, colours, indices, triangles: indices.length / 3 };
}

// --- Rule 4: the horizon plane ----------------------------------------------

/** The horizon disc's outer radius (`0x53020`). */
export const HORIZON_MAX_RADIUS = 340000;

/** One horizon ring: its radius and the haze weight of its edge. */
export interface HorizonRing {
  r: number;
  haze: number;
}

/**
 * The horizon disc's radii: ring k has width `30·(k+1)`, so `r_n = 15n(n+1)`,
 * while `r < 340000` (~150 rings). The haze sample is
 * `(ftol(camx) + r, ftol(camy), min_elevation)`.
 */
export function horizonRings(inputs: AtmosphereInputs): HorizonRing[] {
  const rings: HorizonRing[] = [];
  let step = 0;
  let r = 0;
  while (r < HORIZON_MAX_RADIUS) {
    const sample: Vec3 = [
      Math.trunc(inputs.camera[0]) + r,
      Math.trunc(inputs.camera[1]),
      inputs.minElevation,
    ];
    const h = hazeH(inputs.camera, sample, inputs.minElevation, inputs.hazeDensity);
    rings.push({ r, haze: hazeWeight(inputs.hazeDensity, h) });
    step = Math.trunc(step + 30);
    r += step;
  }
  return rings;
}

/**
 * The horizon mesh: a flat polar disc at `z = min_elevation`, 120 longitudes
 * per ring (−180..<180 step 3°), one colour per ring edge.
 *
 * The glint (rule 4) is the sun reflected about the plane normal dotted with
 * the view direction, raised to the horizon slot's Phong sharpness — the
 * exact arguments are open (atmosphere.md open question 5).
 */
export function horizonPlane(inputs: AtmosphereInputs, horizon: SlotColour): ColourMesh {
  const rings = horizonRings(inputs);
  const columns = 120;
  const positions = new Float32Array(rings.length * columns * 3);
  const colours = new Float32Array(rings.length * columns * 3);
  const sun = inputs.sunDir;
  for (let row = 0; row < rings.length; row += 1) {
    const ring = rings[row]!;
    for (let col = 0; col < columns; col += 1) {
      const t = (-180 + col * 3) * DEG;
      const vx = ring.r * Math.cos(t);
      const vy = ring.r * Math.sin(t);
      const index = row * columns + col;
      positions[index * 3] = inputs.camera[0] + vx;
      positions[index * 3 + 1] = inputs.camera[1] + vy;
      positions[index * 3 + 2] = inputs.minElevation;
      let flare = 0;
      if (inputs.phong && horizon.phongIntensity !== 0) {
        // Mirror the sun about the up normal and dot with the view direction.
        const view = normalize([vx, vy, -inputs.camera[2] + inputs.minElevation]);
        const reflected: Vec3 = [sun[0], sun[1], -sun[2]];
        const d = Math.max(Math.min(dot(reflected, view), 1), 0);
        flare = Math.trunc(Math.pow(d, horizon.phongSharpness) * 256);
      }
      // Enhanced aerial perspective reads the vertex's own position so the
      // horizon picks up the sun-ward in-scatter by azimuth.
      const sample: Vec3 = [inputs.camera[0] + vx, inputs.camera[1] + vy, inputs.minElevation];
      // The physical sky hazes the plane per fragment (ATMOSPHERE_FRAGMENT).
      const physical = inputs.physicalSky === true;
      const colour = evaluate(
        horizon.rgb,
        inputs.reference,
        inputs.phong ? horizon.phongIntensity : 0,
        flare,
        physical ? 0 : ring.haze,
        inputs.hazeLit,
        inputs,
        physical ? undefined : aerialFor(inputs, sample, inputs.hazeLit),
      );
      colours[index * 3] = colour[0] / 255;
      colours[index * 3 + 1] = colour[1] / 255;
      colours[index * 3 + 2] = colour[2] / 255;
    }
  }
  const indices = ringIndices(rings.length, columns);
  return { positions, colours, indices, triangles: indices.length / 3 };
}

// --- Rule 5: stars -----------------------------------------------------------

/** The star field: world positions plus the packed byte colours. */
export interface StarField {
  positions: Float32Array;
  colours: Float32Array;
  count: number;
  /**
   * Per-star point-size multiplier, only set by the catalogue path. The star
   * shader reads it under `#if STAR_CATALOGUE`; the procedural path leaves it
   * absent so the Classic draw is unchanged.
   */
  sizes?: Float32Array;
}

/**
 * The decoded star splat's *phase* ( → ).
 *
 * The renderer's AA path writes a 3×3 opaque source block at
 * `trunc(2p)+{0,1,2}²` — half colour `c>>1` at the corners, full `c` at the
 * plus — and the 2×2 box reduce averages it into one 2×2 *output* block. Every
 * one of those nine writes lands inside the reduce cells of output pixels
 * `floor(p)` and `floor(p)+1`, and the darkest corner of the output block is
 * the one **nearest** the star's sub-pixel position `p`, i.e.
 * `round(p)` per axis (half up), not always the block's top-left.
 *
 * This returns that corner as an offset from `floor(p)` per axis: 0 = the
 * left/top half of the block, 1 = the right/bottom half. Measured on
 * the render fixtures: 328 of 425 clean stars sit at a fractional
 * position ≥ 0.5 on some axis and all 328 put their darkest corner at
 * `round(p)` (mean error 0.54 levels vs 17.4 for the fixed top-left; see
 * the test notes).
 */
export function starBlockLocal(x: number, y: number): [number, number] {
  const phase = (v: number): number => {
    const frac = v - Math.floor(v);
    return frac >= 0.5 ? 1 : 0;
  };
  return [phase(x), phase(y)];
}

/**
 * Which of the three decoded coverage levels a 2×2 block quadrant takes:
 *
 * - 0 — nearest corner: `(3c + h)/4`, i.e. `0.875c` opaque;
 * - 1 — the two adjacent corners: `(2k + c + h)/4`, i.e. `0.75c` at 50 %;
 * - 2 — the diagonal: `(3k + h)/4`, i.e. `0.5c` at 25 %.
 *
 * `h = c>>1` per channel; the two blend forms are equal up to the renderer's
 * integer rounding. `quadrant` is the sprite quadrant (0 = left/top) and
 * `local` comes from `starBlockLocal`.
 */
export function starQuadrantLevel(
  qx: number,
  qy: number,
  local: readonly [number, number],
): 0 | 1 | 2 {
  const distance = Math.abs(qx - local[0]) + Math.abs(qy - local[1]);
  return distance === 0 ? 0 : distance === 1 ? 1 : 2;
}

/**
 * The star field from the kernel's 10 000-entry table (`atmosphere::star_map`).
 *
 * Each star sits at `(camx + x, camy + y, camz + z)` — camera-relative in all
 * three axes — and is drawn with its packed byte colour, *not* through the
 * evaluator (no exposure, no haze).
 *
 * With the Enhanced `starCatalogue` flag on, the procedural table is ignored
 * and the curated catalogue (`render/starCatalogue.ts`) supplies positions,
 * B−V colours and magnitude-scaled point sizes instead. The sprite coverage
 * and the antialiased 2×2 splat are unchanged: only the source of the stars
 * differs.
 */
export function starField(inputs: AtmosphereInputs, table: Uint8Array): StarField {
  if (inputs.starCatalogue) return catalogueStarField(inputs.camera);
  const count = Math.floor(table.length / 10);
  const positions = new Float32Array(count * 3);
  const colours = new Float32Array(count * 3);
  const i16 = (offset: number): number =>
    ((table[offset]! | (table[offset + 1]! << 8)) << 16) >> 16;
  for (let i = 0; i < count; i += 1) {
    positions[i * 3] = inputs.camera[0] + i16(i * 10);
    positions[i * 3 + 1] = inputs.camera[1] + i16(i * 10 + 2);
    positions[i * 3 + 2] = inputs.camera[2] + i16(i * 10 + 4);
    colours[i * 3] = table[i * 10 + 7]! / 255;
    colours[i * 3 + 1] = table[i * 10 + 8]! / 255;
    colours[i * 3 + 2] = table[i * 10 + 9]! / 255;
  }
  return { positions, colours, count };
}

// --- Rule 6: sun and moon discs ---------------------------------------------

/** A textured sphere's vertex: position, colour and UV. */
export interface DiscMesh {
  positions: Float32Array;
  colours: Float32Array;
  uvs: Float32Array;
  indices?: Uint32Array;
  triangles: number;
  /** The sphere's centre in world space (the phase shading's origin). */
  centre: Vec3;
  /** False when the slot colour is black: the renderer draws nothing. */
  visible: boolean;
}

/** One slot's level-0 texture map, RGBA8 top-down ('s record). */
export interface DiscTexture {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/**
 * The untextured disc's map: a **1×1 opaque texel of the slot colour**.
 *
 * / build `0xff000000 + slot RGB` and pass width = height =
 * 1 when the slot's flag (/) is clear, so the same textured
 * path samples the slot colour. This is VistaScape's fallback and keeps an
 * untextured sun/moon pixel-identical.
 */
export function solidDiscTexture(rgb: Rgb): DiscTexture {
  return {
    width: 1,
    height: 1,
    pixels: new Uint8Array([rgb[0], rgb[1], rgb[2], 255]),
  };
}

/**
 * The renderer's texel fetch: the disc UV is in texels, so round
 * down and wrap with the map's size (repeat), then read the RGBA8 word.
 *
 *  keeps u/v as 8.8 fixed-point, reduces them modulo `w<<8` /
 * `h<<8` (adding the modulus for negatives) and shifts right 8 — nearest with
 * repeat, no filtering and no mip. The fetched word is `0xAARRGGBB`.
 */
export function discTexel(
  texture: DiscTexture,
  u: number,
  v: number,
): [number, number, number, number] {
  const w = Math.max(1, texture.width);
  const h = Math.max(1, texture.height);
  const x = ((Math.floor(u) % w) + w) % w;
  const y = ((Math.floor(v) % h) + h) % h;
  const offset = (y * w + x) * 4;
  return [
    texture.pixels[offset] ?? 0,
    texture.pixels[offset + 1] ?? 0,
    texture.pixels[offset + 2] ?? 0,
    texture.pixels[offset + 3] ?? 255,
  ];
}

/**
 * The disc's final colour at one texture coordinate — the CPU reference of
 * `DISC_FRAGMENT` (keep them in step).
 *
 * : an opaque texel (or a black slot colour) becomes the material in
 * `evaluate(texel, shade, 0, 0, haze, hazeColour)`, so the same shade, haze and
 * exposure apply to the map; a partly transparent texel blends that with the
 * slot's evaluated colour by `alpha/255` (alpha = 0 keeps the slot colour).
 * `material` is the slot RGB (0..255), which is also the 1×1 fallback texel.
 */
export function discPixel(
  material: Rgb,
  texture: DiscTexture,
  u: number,
  v: number,
  shade: number,
  haze: number,
  hazeColour: Rgb,
  inputs: Pick<AtmosphereInputs, 'sun' | 'ambient' | 'gain'>,
  aerial?: AerialInputs,
): Rgb {
  const [r, g, b, alpha] = discTexel(texture, u, v);
  const litTexel = evaluate([r, g, b], shade, 0, 0, haze, hazeColour, inputs, aerial);
  if (alpha >= 255) return litTexel;
  const litSlot = evaluate(material, shade, 0, 0, haze, hazeColour, inputs, aerial);
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    out[c] = Math.trunc((litTexel[c]! * alpha + litSlot[c]! * (255 - alpha)) / 255);
  }
  return out;
}

/** : the sun's radius per unit of `sun_size`. */
export const SUN_RADIUS_SCALE = 6.923e8;
/** : the moon's radius per unit of `moon_size`. */
export const MOON_RADIUS_SCALE = 1.728e6;
/** : the moon's shade scale, `ftol(sqrt(dot)·255.9)`. */
export const MOON_SHADE_SCALE = 255.9;

/**
 * The moon's phase shade at a surface normal.
 *
 * `shade = ftol(sqrt(max(dot(sun, n̂), 0)) · 255.9)`, with `sun` the unit light
 * vector and `n` the **rotated local sphere vertex** — i.e. the world normal
 * of the moon's surface. The moon's position and its texture rotation do not
 * enter: the sphere's normals cover every direction, so rotating the body
 * only relabels them. The terminator is `dot = 0`; the `sqrt` brightens the
 * lit side towards the sub-solar point.
 */
export function moonShade(sunDir: Vec3, normal: Vec3): number {
  const length = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const d = Math.max(dot(sunDir, normal) / length, 0);
  return Math.trunc(Math.sqrt(d) * MOON_SHADE_SCALE);
}

/**
 * The number of sphere subdivisions: `clamp(ftol(sqrt(max(W,H)·R·2/dist)), 4, 18)`.
 *
 * `max(W,H)` is the frame's max dimension, not a texture's; antialiasing
 * doubles it. Fed a 1×1 texture size the clamp pins every untextured disc at
 * 4, i.e. a 16-gon silhouette instead of the usual 72-gon.
 */
export function discSubdivisions(
  radius: number,
  distance: number,
  imageWidth: number,
  imageHeight: number,
  factor: number,
  antialiasing = false,
): number {
  // `n = clamp(ftol(sqrt(max(W,H) · R · focal / dist)), 4, 18)`; `focal` is the
  // lens factor F, which the docs quote as its value 2.0. The
  // antialiased vidmem is twice the image size, so `max(W,H)` doubles with it.
  const maxdim = Math.max(imageWidth, imageHeight) * (antialiasing ? 2 : 1);
  const n = Math.trunc(Math.sqrt((maxdim * radius * factor) / Math.max(distance, 1)));
  return Math.min(18, Math.max(4, n));
}

/** Rotate a local vector by the three Euler angles (degrees), X then Y then Z. */
export function rotateXYZ(p: Vec3, rotation: Vec3): Vec3 {
  const [rx, ry, rz] = rotation.map((a) => a * DEG) as [number, number, number];
  let [x, y, z] = p;
  let c = Math.cos(rx);
  let s = Math.sin(rx);
  [y, z] = [y * c - z * s, y * s + z * c];
  c = Math.cos(ry);
  s = Math.sin(ry);
  [x, z] = [x * c + z * s, -x * s + z * c];
  c = Math.cos(rz);
  s = Math.sin(rz);
  [x, y] = [x * c - y * s, x * s + y * c];
  return [x, y, z];
}

/**
 * The sun/moon sphere: a UV sphere of radius `radius` at `pos`,
 * tessellated at `90/n` degrees, north and south hemispheres mirrored, rotated
 * by the three Euler angles, shaded per vertex, then translated.
 *
 * The sun is emissive (`shade 255`); the moon's shade is the phase terminator
 * `ftol(sqrt(max(dot(sun, p̂), 0))·255.9)` from the *light* direction
 * (`moonShade`). Both are coloured through the evaluator with the
 * world-origin haze (slot 0x19) and no specular; a black slot colour draws
 * nothing.
 *
 * **The moon keeps only its near hemisphere.** The renderer paints the whole
 * sphere in one lon/lat order and its painter's order leaves the near surface
 * visible; the reference's phase field fits the *front* normals to 3 levels
 * ([moon-phase](../../../the test notes)). VistaScape's
 * atmosphere pass has no depth test, so the far hemisphere would paint over the
 * near one — every quad whose outward normal faces away from the camera is
 * therefore dropped. An untextured sun is left whole: it is emissive and
 * uniform, so its pixels do not depend on which half wins. A **mapped** sun is
 * culled like the moon, because its two hemispheres sample different UVs and
 * the renderer's painter order shows the near one.
 *
 * `textureSize` is the slot map's width/height in texels (`[1, 1]` for the
 * 1×1 colour texel); it scales the UV (: `u = w·lon/360`,
 * `v = h/2 ∓ (h/2)·lat/90`). `textured` marks a real map (the far-hemisphere
 * cull for the sun).
 */
export function disc(
  inputs: AtmosphereInputs,
  slot: SlotColour,
  position: Vec3,
  radius: number,
  rotation: Vec3,
  kind: 'sun' | 'moon',
  textureSize: [number, number] = [1, 1],
  textured = false,
): DiscMesh {
  const visible = slot.rgb[0] !== 0 || slot.rgb[1] !== 0 || slot.rgb[2] !== 0;
  const distance = Math.hypot(
    position[0] - inputs.camera[0],
    position[1] - inputs.camera[1],
    position[2] - inputs.camera[2],
  );
  const n = discSubdivisions(
    radius,
    distance,
    inputs.imageSize[0],
    inputs.imageSize[1],
    inputs.factor,
    inputs.antialiasing,
  );
  const stepDeg = 90 / n;
  const lats: number[] = [];
  for (let lat = 0; lat <= 90.1; lat += stepDeg) lats.push(lat);
  const lons: number[] = [];
  for (let lon = 0; lon <= 360.1; lon += stepDeg) lons.push(lon);

  const originHaze = hazeH(inputs.camera, [0, 0, 0], inputs.minElevation, inputs.hazeDensity);
  const haze = hazeWeight(inputs.hazeDensity, originHaze);
  const origin = [0, 0, 0] as Vec3;
  const aerial = aerialFor(inputs, origin, inputs.skyHazeLit);

  const columns = lons.length;
  const rows = lats.length;
  const vertexCount = rows * columns * 2;
  const positions = new Float32Array(vertexCount * 3);
  const colours = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  // The outward surface normal per vertex (the rotated local direction), for
  // the moon's near-hemisphere cull.
  const normals = new Float32Array(vertexCount * 3);
  const indices: number[] = [];

  for (let r = 0; r < rows; r += 1) {
    const lat = lats[r]!;
    for (let c = 0; c < columns; c += 1) {
      const lon = lons[c]!;
      const cl = Math.cos(lat * DEG);
      const sl = Math.sin(lat * DEG);
      const co = Math.cos(lon * DEG);
      const so = Math.sin(lon * DEG);
      for (let hemi = 0; hemi < 2; hemi += 1) {
        const sign = hemi === 0 ? 1 : -1;
        const local: Vec3 = [radius * cl * co, radius * cl * so, sign * radius * sl];
        const rotated = rotateXYZ(local, rotation);
        const index = (r * columns + c) * 2 + hemi;
        positions[index * 3] = position[0] + rotated[0];
        positions[index * 3 + 1] = position[1] + rotated[1];
        positions[index * 3 + 2] = position[2] + rotated[2];
        const length = Math.hypot(rotated[0], rotated[1], rotated[2]) || 1;
        normals[index * 3] = rotated[0] / length;
        normals[index * 3 + 1] = rotated[1] / length;
        normals[index * 3 + 2] = rotated[2] / length;
        const u = (textureSize[0] * lon) / 360;
        const v =
          hemi === 0
            ? textureSize[1] / 2 - (textureSize[1] / 2) * (lat / 90)
            : textureSize[1] / 2 + (textureSize[1] / 2) * (lat / 90);
        uvs[index * 2] = u;
        uvs[index * 2 + 1] = v;
        const shade = kind === 'moon' ? moonShade(inputs.sunDir, rotated) : 255;
        const colour = evaluate(slot.rgb, shade, 0, 0, haze, inputs.skyHazeLit, inputs, aerial);
        colours[index * 3] = colour[0] / 255;
        colours[index * 3 + 1] = colour[1] / 255;
        colours[index * 3 + 2] = colour[2] / 255;
      }
    }
  }
  // Direction from the sphere's centre to the camera: the near-hemisphere test.
  const toCamera = normalize([
    inputs.camera[0] - position[0],
    inputs.camera[1] - position[1],
    inputs.camera[2] - position[2],
  ]);
  // Quads over the (lat, lon) grid, one per hemisphere. A mapped sun is culled
  // like the moon so its near hemisphere's UVs win (the renderer's painter
  // order); the uniform untextured sun keeps both.
  const cullFar = kind === 'moon' || textured;
  for (let r = 0; r + 1 < rows; r += 1) {
    for (let c = 0; c + 1 < columns; c += 1) {
      for (let hemi = 0; hemi < 2; hemi += 1) {
        const a = (r * columns + c) * 2 + hemi;
        const b = (r * columns + c + 1) * 2 + hemi;
        const cc = ((r + 1) * columns + c) * 2 + hemi;
        const d = ((r + 1) * columns + c + 1) * 2 + hemi;
        if (cullFar && quadFacesAway(normals, a, b, cc, d, toCamera)) continue;
        if (hemi === 0) indices.push(a, b, d, a, d, cc);
        else indices.push(a, d, b, a, cc, d);
      }
    }
  }
  return {
    positions,
    colours,
    uvs,
    indices: new Uint32Array(indices),
    triangles: indices.length / 3,
    centre: [position[0], position[1], position[2]],
    visible,
  };
}

/**
 * True when a quad's mean outward normal points away from the camera, i.e. the
 * quad belongs to the sphere's far hemisphere. A lat/lon cell of a sphere is
 * small (90/n degrees), so the mean of its four vertex normals is its face
 * normal to well under a degree.
 */
function quadFacesAway(
  normals: Float32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  toCamera: Vec3,
): boolean {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const index of [a, b, c, d]) {
    x += normals[index * 3]!;
    y += normals[index * 3 + 1]!;
    z += normals[index * 3 + 2]!;
  }
  return dot(normalize([x, y, z]), toCamera) <= 0;
}
