/**
 * M9 step 4: the house layer and the house template parser.
 *
 * Covers the render-side glue, not the geometry (the kernel's `objects.rs` and
 * `kernel/tests/m9_objects.rs` own rules 3–6): which document objects become
 * houses, the `[col, row, code]` flattening the kernel takes, and the packed
 * template layout `objects::pack_templates` writes.
 */
import { describe, expect, it } from 'vitest';

import { houseCells, houseCode, HOUSE_INSTANCE_STRIDE } from '@/scene/houseLayer';
import type { SceneDocument, SceneObject } from '@/scene/document';
import { HOUSE_VERTEX_FLOATS, parseHouseTemplates } from '@/render/houses';
import { sunVector } from '@/render/lighting';
import { evaluate, flareTerm } from '@/render/atmosphere';
import {
  HOUSE_FRAGMENT,
  HOUSE_VERTEX,
  ROOF_SHADE_NORMAL,
  ROOF_SPEC_NORMAL,
} from '@/render/shaders/houses';

/** `houseCells` reads nothing but the document's object list. */
function cells(objects: SceneObject[]): Int32Array {
  return houseCells({ objects } as SceneDocument);
}

describe('the house layer', () => {
  it('maps the four house types to 0x48..=0x4b and nothing else', () => {
    expect(houseCode('house1')).toBe(0x48);
    expect(houseCode('house4')).toBe(0x4b);
    expect(houseCode('oak')).toBeNull();
    expect(houseCode('palm')).toBeNull();
  });

  it('flattens only the houses to [col, row, code] triples', () => {
    expect(
      Array.from(
        cells([
          { type: 'house1', cell: [111, 160], rotation: 0 },
          { type: 'oak', cell: [4, 3], rotation: 0 },
          { type: 'house4', cell: [161, 110], rotation: 0 },
        ]),
      ),
    ).toEqual([111, 160, 0x48, 161, 110, 0x4b]);
  });

  it('leaves no triples without houses (the kernel then gets an empty list)', () => {
    expect(cells([{ type: 'pine', cell: [1, 2], rotation: 0 }]).length).toBe(0);
  });

  it('keeps the kernel instance stride (x, y, z, a, b, h, code, r1, r2, r3)', () => {
    expect(HOUSE_INSTANCE_STRIDE).toBe(10);
  });
});

describe('parseHouseTemplates', () => {
  /** One code's template packed the way `objects::pack_templates` writes it. */
  function pack(entries: { code: number; gable: boolean; indices: number[] }[]): Float32Array {
    const out: number[] = [1, entries.length];
    for (const entry of entries) {
      const vertices = [0, 0, 0, 1, 0, 0, 1, 0, 0];
      out.push(entry.code, entry.gable ? 1 : 0, 1, entry.indices.length);
      out.push(...vertices, ...entry.indices);
    }
    return Float32Array.from(out);
  }

  it('parses one template per code with its gable flag, vertices and indices', () => {
    const parsed = parseHouseTemplates(
      pack([
        { code: 0x48, gable: true, indices: [0, 1, 2] },
        { code: 0x4b, gable: false, indices: [0, 1, 2] },
      ]),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.code).toBe(0x48);
    expect(parsed[0]!.gable).toBe(true);
    expect(parsed[0]!.vertices.length).toBe(HOUSE_VERTEX_FLOATS);
    expect(Array.from(parsed[0]!.indices)).toEqual([0, 1, 2]);
    expect(parsed[1]!.code).toBe(0x4b);
    expect(parsed[1]!.gable).toBe(false);
  });

  it('reads nine floats per vertex (position, normal, face group, uv)', () => {
    expect(HOUSE_VERTEX_FLOATS).toBe(9);
  });

  it('ignores a buffer of another version', () => {
    expect(parseHouseTemplates(Float32Array.from([3, 1]))).toEqual([]);
  });
});

/**
 * The three candidates O2 separated: the
 * texel is the **material** (not a multiply with the slot, not a pre-shaded
 * pixel), the level is `trunc(sqrt(t·fit))` from the decoded formula, and the
 * face's `v` mirror is in the template (the kernel tests pin the values).
 */
describe('the house shading rules in the shaders', () => {
  it('uses the texel as the material on a textured face', () => {
    // Textured: `m` is the sample (blended with the jittered slot colour when
    // the texel is translucent); untextured: the jittered slot colour.
    expect(HOUSE_FRAGMENT).toContain(
      'vec4 texel = sampleTextureClass(int(entry.g), vec3(vUv, float(entry.r)), level);',
    );
    expect(HOUSE_FRAGMENT).toContain(
      'm = blendTranslucentTexel(texel.rgb * 255.0, texel.a, untextured, blend);',
    );
    expect(HOUSE_FRAGMENT).toContain('vec3 m;');
    expect(HOUSE_FRAGMENT).not.toMatch(/m = sampleTextureClass[^;]*\* base/);
  });

  it('gates the translucent-texel blend on the raw slot colour (R16)', () => {
    // the renderer sets the span vertex flag 0xff iff the colour-table entry's RGB
    // is not all zero; flag 0 keeps the texel opaque (its alpha is the
    // coverage byte in the renderer).
    expect(HOUSE_FRAGMENT).toContain('bool blend = any(greaterThan(base, vec3(0.0)));');
    expect(HOUSE_FRAGMENT).toContain('vec3 untextured = clamp(base - vJitter, 0.0, 255.0);');
  });

  it('derives the mip level from the decoded LOD formula', () => {
    expect(HOUSE_VERTEX).toContain('float t = (d / uHouseLod.x) / uHouseLod.y;');
    expect(HOUSE_FRAGMENT).toContain(
      'float level = clamp(floor(sqrt(max(vMipT, 0.0) * fit)), 0.0, 7.0);',
    );
  });
});

/**
 * O10: the gabled roof's shading normal is the emitter's own argument pair
 * `(30,0,±20)` crossed to `(0,∓20,30)`, fixed in template space. The probe
 * measures the
 * reference's roof light term at 148 on the shipped 45°/az −90 sun; the
 * emitter predicts 150, VistaScape's old inverse-transpose term 169 (h 3, b 4)
 * and the drawn slope (ridge 1.5h) 120. A second house (b 5, h 2) reads the
 * same 148 although its drawn slope tilts only 11.3° in VistaScape.
 */
describe('the gabled roof shading normal (O10)', () => {
  const termWith = (n: readonly [number, number, number], s: readonly number[]) => {
    const d = n[0] * s[0]! + n[1] * s[1]! + n[2] * s[2]!;
    return Math.min(255, Math.floor(Math.max(0, d) * 256));
  };
  const term = (n: readonly [number, number, number], azimuth: number, declination: number) =>
    termWith(n, sunVector(azimuth, declination));
  const normalize = (v: readonly [number, number, number]) => {
    const l = Math.hypot(...v);
    return [v[0] / l, v[1] / l, v[2] / l] as [number, number, number];
  };
  const emitter = normalize([ROOF_SHADE_NORMAL[0], -ROOF_SHADE_NORMAL[1], ROOF_SHADE_NORMAL[2]]);
  const emitterPlus = normalize([0, ROOF_SHADE_NORMAL[1], ROOF_SHADE_NORMAL[2]]);

  it('pins the emitter pair and its 33.7° tilt', () => {
    expect(ROOF_SHADE_NORMAL).toEqual([0, 20, 30]);
    const tilt = (Math.atan2(ROOF_SHADE_NORMAL[1], ROOF_SHADE_NORMAL[2]) * 180) / Math.PI;
    expect(tilt).toBeCloseTo(33.69, 1);
  });

  it('reads the measured 148 at the shipped camera (45°, az −90)', () => {
    // The sun is on ±x, so both slopes read the same term.
    expect(term(emitter, -90, 45)).toBe(150);
    expect(term(emitter, 90, 45)).toBe(150);
    // The old inverse-transpose normal for the probe house (b 4, h 3).
    const old = normalize([0, -0.4472 / 4, 0.8944 / 3]);
    expect(term(old, -90, 45)).toBe(169);
    // The drawn slope (ridge at 1.5h = 4.5 m over b 4).
    const slope = Math.atan2(4.5, 4);
    expect(term([0, -Math.sin(slope), Math.cos(slope)], -90, 45)).toBe(120);
  });

  it('darkens both slopes symmetrically at az −90 (hypothesis a)', () => {
    // The probe reads 148 on both slopes; a light vector with a y component
    // (hypothesis b) would brighten one and darken the other.
    expect(term(emitter, -90, 45)).toBe(term(emitterPlus, -90, 45));
    const shifted = sunVector(-70, 45);
    expect(termWith(emitter, shifted)).not.toBe(termWith(emitterPlus, shifted));
  });

  it('does not follow the drawn slope (b 5, h 2 reads the same 148)', () => {
    const shallow = normalize([0, -0.4472 / 5, 0.8944 / 2]);
    expect(term(shallow, -90, 45)).toBe(177);
    expect(term(emitter, -90, 45)).toBe(150);
  });

  it('applies the gated normal in the vertex shader', () => {
    expect(HOUSE_VERTEX).toContain('if (uGable > 0.5 && group == 2) {');
    expect(HOUSE_VERTEX).toContain(
      `vec3 emitter = vec3(0.0, roofSign * ${ROOF_SHADE_NORMAL[1].toFixed(1)}, ${ROOF_SHADE_NORMAL[2].toFixed(1)});`,
    );
    expect(HOUSE_VERTEX).toContain(
      'float lightTerm = clamp(floor(dot(shadeNormal, normalize(uSunDir.xyz)) * 256.0), 0.0, 255.0);',
    );
  });
});

/**
 * O13: the house specular is the terrain's `256 · pow` scale, with a fixed 45°
 * roof normal and one view vector per house.
 *
 * Every face block of both drawers (the gabled and box paths) evaluates the
 * emitter's chain:
 *
 *   flare    = ftol(pow(clamp(R·V, 0, 1), sharpness) · 256.0)   // 256-scaled
 *   specular = trunc(sun · intensity · flare / 65536)
 *
 * with `R = 2N(N·L) − L`, `N` the face's normal — a gabled roof quad's is the
 * literal `(0,∓0.7071068,0.7071068)` = √½ (`0x3f34fdf4`), every other face's is
 * geometric — and `V` the house's one view vector,
 * `normalise(camera − (x, y, z + h/2))`.
 *
 * `flareTerm` and `evaluate` are the production CPU twins of the two halves of
 * that chain, so these tests pin the real formulas against the O10 probe's
 * frames.
 */
describe('the gabled roof specular (O13)', () => {
  // The probe's house A: house1 at cell (120,124) on a 30 m grid (a/b/h = 5/4/3)
  // on flat 900 m ground, with the camera 40 m out on +y and 22 m up — the O10
  // probe's camera. `placed.v4s` slots 0x44..0x47 carry [75, 20, 0, 0, 100], and
  // the probe's roof texture is solid 128.
  const HOUSE = { x: 3735, y: 3615, z: 900, h: 3 };
  const CAMERA = [3735, 3655, 922] as const;
  const INTENSITY = 75;
  const SHARP = 20;
  const TEXEL = 128;
  const SUN = [237, 237, 237] as const;
  const AMBIENT = [17, 17, 17] as const;

  const normalise = (v: readonly number[]): [number, number, number] => {
    const l = Math.hypot(v[0]!, v[1]!, v[2]!);
    return [v[0]! / l, v[1]! / l, v[2]! / l];
  };
  const dot = (a: readonly number[], b: readonly number[]) =>
    a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  /** `2N(N·L) − L`, the sun mirrored about the face normal. */
  const reflect = (n: readonly number[], light: readonly number[]) => {
    const d = 2 * dot(n, light);
    return [d * n[0]! - light[0]!, d * n[1]! - light[1]!, d * n[2]! - light[2]!] as const;
  };

  const emitterNormal = normalise([0, 20, 30]);
  const specNormal45 = normalise([0, ROOF_SPEC_NORMAL[1], ROOF_SPEC_NORMAL[2]]);
  // One V per house, from the cell point at half wall height.
  const view = normalise([
    CAMERA[0] - HOUSE.x,
    CAMERA[1] - HOUSE.y,
    CAMERA[2] - (HOUSE.z + Math.floor(HOUSE.h / 2)),
  ]);

  /** The rebuilt flat-ground shade word, `ftol(256·sin d)`. */
  const flatWord = (declination: number) =>
    Math.min(255, Math.trunc(256 * Math.sin((declination * Math.PI) / 180)));
  /** `gain = (255 − ref)/3 + 48 − 128 + 2·exposure`, auto exposure on. */
  const gain = (declination: number) =>
    Math.trunc((255 - flatWord(declination)) / 3) + 48 - 128 + 2 * 128;

  /**
   * The emitter's per-face colour. `scale` is the flare's multiplier: 256 is the
   * decoded 256-scaled product, 1 is VistaScape's old float read (which gives 0.0
   * there) and 0 removes the term outright.
   */
  const faceColour = (
    azimuth: number,
    declination: number,
    specNormal: readonly number[],
    scale: number,
  ): number => {
    const light = sunVector(azimuth, declination);
    const lightTerm = Math.min(255, Math.max(0, Math.floor(256 * dot(emitterNormal, light))));
    const shade = Math.floor((flatWord(declination) + 3 * lightTerm) / 4);
    const reflected = reflect(specNormal, light);
    const flare =
      scale === 256
        ? flareTerm(reflected, view, SHARP)
        : Math.trunc(Math.pow(Math.max(0, dot(reflected, view)), SHARP) * scale);
    return evaluate([TEXEL, TEXEL, TEXEL], shade, INTENSITY, flare, 0, [0, 0, 0], {
      sun: [...SUN] as [number, number, number],
      ambient: [...AMBIENT] as [number, number, number],
      gain: gain(declination),
    })[0]!;
  };

  it('pins the 45° specular normal beside the 33.7° light normal', () => {
    expect(ROOF_SPEC_NORMAL).toEqual([0, Math.SQRT1_2, Math.SQRT1_2]);
    const tilt = (Math.atan2(ROOF_SPEC_NORMAL[1], ROOF_SPEC_NORMAL[2]) * 180) / Math.PI;
    expect(tilt).toBeCloseTo(45, 6);
    // A *second* constant: the light term keeps O10's (0,20,30).
    expect(ROOF_SPEC_NORMAL).not.toEqual(ROOF_SHADE_NORMAL);
  });

  it("reads the O10 probe's four rows within half a level", () => {
    // The probe's measured mask means:
    // the +y slope at az +30/d 45 and d 65 carries the highlight, d 25 and
    // az −90 do not.
    const rows = [
      ['az +30, d 45', 30, 45, 186.6],
      ['az +30, d 65', 30, 65, 224.6],
      ['az +30, d 25', 30, 25, 155.6],
      ['az −90, d 45', -90, 45, 124.6],
    ] as const;
    for (const [name, azimuth, declination, measured] of rows) {
      const out = faceColour(azimuth, declination, specNormal45, 256);
      expect(
        Math.abs(out - measured),
        `${name}: model ${out} vs measured ${measured}`,
      ).toBeLessThanOrEqual(0.5);
    }
  });

  it('needs the ×256 VistaScape read as a float — the old formula is inert', () => {
    // `floor(75·d^20) · 237 / 65536` truncates to 0 for every d, so VistaScape's
    // specular never reached the pixel; the emitter's 256-flare adds 55 levels.
    const noSpec = faceColour(30, 65, specNormal45, 0);
    expect(faceColour(30, 65, specNormal45, 1)).toBe(noSpec);
    expect(faceColour(30, 65, specNormal45, 256)).toBe(noSpec + 55);
  });

  it("does not follow VistaScape's inverse-transpose roof normal", () => {
    // b 4, h 3 -> a 20.6° normal: at this camera R·V falls off the highlight,
    // so that model predicts none of the measured +54.6.
    const inverseTranspose = normalise([0, 0.4472 / 4, 0.8944 / 3]);
    const additive = (n: readonly number[]) =>
      faceColour(30, 65, n, 256) - faceColour(30, 65, n, 0);
    expect(additive(inverseTranspose)).toBe(0);
    expect(additive(specNormal45)).toBe(55);
  });

  it('wires the constant, the per-house V and the 256 scale into the shaders', () => {
    // The vertex stage chooses the 45° normal for a gabled roof's face group 2
    // only, and keeps the geometric normal everywhere else.
    expect(HOUSE_VERTEX).toContain('vec3 specNormal = normal;');
    expect(HOUSE_VERTEX).toContain('vec3 specular = vec3(0.0, roofSign * 0.7071068, 0.7071068);');
    expect(HOUSE_VERTEX).toContain('specNormal = specular;');
    expect(HOUSE_VERTEX).toContain('shadeNormal = normalize(emitter);');
    // One view vector per house, from (x, y, z + floor(h/2)) — not the fragment
    // (and the emitter's zero-length answer, (0,0,1), instead of a NaN).
    expect(HOUSE_VERTEX).toContain(
      'vec3 toCamera = uCameraPos.xyz - (aBase + vec3(0.0, 0.0, floor(aScale.z * 0.5)));',
    );
    expect(HOUSE_VERTEX).toContain(
      'vViewDir = toCameraLength > 0.0 ? toCamera / toCameraLength : vec3(0.0, 0.0, 1.0);',
    );
    // The fragment stage evaluates the emitter's `ftol(256·pow(...))` on the
    // face's specular normal and the house's view vector.
    expect(HOUSE_FRAGMENT).toContain(
      '256.0 * pow(clamp(dot(reflect(-sun, normalize(vSpecNormal)), normalize(vViewDir)), 0.0, 1.0),',
    );
    expect(HOUSE_FRAGMENT).toContain('spec = floor(attributes.r * flare);');
    expect(HOUSE_FRAGMENT).toContain('floor(uLight.rgb * spec / 65536.0)');
    // No per-fragment normal or camera vector survives in the specular.
    expect(HOUSE_FRAGMENT).not.toContain('vNormal');
    expect(HOUSE_FRAGMENT).not.toContain('normalize(uCameraPos.xyz - vWorld)');
  });
});
