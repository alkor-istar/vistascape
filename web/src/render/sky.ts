/**
 * The physical sky's GPU side (Enhanced `physicalSky`, plan section 3): the
 * one RGBA16F atlas every lit pass samples, and the passes that fill it.
 *
 * - The kernel's transmittance and multi-scattering tables are uploaded into
 *   both a small *source* texture and the atlas (`HALF_FLOAT` uploads and
 *   `RGBA16F` filtering are WebGL2 core).
 * - On a device that can render to half floats (and is not the low tier),
 *   the sky-view table and the aerial-perspective volume are rendered into
 *   the atlas from the source texture whenever the sky's sun, the camera
 *   altitude or the atmosphere changes. Reading the source (not the atlas)
 *   keeps the passes free of framebuffer feedback loops.
 * - Otherwise the atlas holds only the two kernel tables and the shaders
 *   march 8 steps per fragment (`skyPlan`).
 *
 * The atlas is bound once per frame on `SKY_ATLAS_UNIT`; every program's
 * `uSkyAtlas` sampler is pointed there when it is compiled
 * (`ProgramCache` sampler bindings).
 */
import type { SceneSettings } from '@/scene/schema.gen';

import type { QualityTier } from './gpu/device';
import type { ProgramCache } from './gpu/program';
import type { UniformBlock } from './gpu/uniforms';
import { hazeLit, type Rgb } from './lighting';
import {
  AERIAL_VOLUME_FRAGMENT,
  SKY_ATLAS_UNIT,
  SKY_LUT_VERTEX,
  SKY_VIEW_FRAGMENT,
} from './shaders/sky';
import {
  AERIAL_SLICE_SIZE,
  AERIAL_VOLUME_RANGE_KM,
  ATLAS_AERIAL_ORIGIN,
  ATLAS_MULTI_SCATTER_ORIGIN,
  ATLAS_SKY_VIEW_ORIGIN,
  MULTI_SCATTER_SIZE,
  SKY_RADIANCE_SCALE,
  SKY_SOURCE_HEIGHT,
  SKY_SOURCE_WIDTH,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
  atmosphereParams,
  mieTint,
  physicalSunCoefficient,
  skyAltitudeKm,
  skyPlan,
  skySunDirection,
  type AtmosphereParams,
  type SkyPlan,
} from './skyModel';
import { solarPosition } from './sunPosition';

/** The lit colours one sky model gives the frame. */
export interface SkyLighting {
  sun: Rgb;
  hazeLit: Rgb;
  skyHazeLit: Rgb;
}

/** Everything a frame needs to draw the physical sky (null: slot sky). */
export interface PhysicalSkyFrame {
  tables: Uint16Array;
  params: AtmosphereParams;
  /** The sky's sun (may be below the horizon when `sun_from_time` is on). */
  sun: Rgb;
  /** Camera altitude, km. */
  altitude: number;
  mieTint: Rgb;
  /** The lighting under the physical sky, and the slot sky's for a flag-off frame. */
  physical: SkyLighting;
  classic: SkyLighting;
  /** False when the sky's sun is below the horizon: no sun disc is drawn. */
  sunVisible: boolean;
}

/**
 * The sky's sun elevation in degrees. Twilight: the stored
 * `sun_declination` is clamped to the horizon, so with `sun_from_time` on the
 * *true* elevation is recomputed from the date, time and location (it may be
 * negative); otherwise the stored angle is used.
 */
export function skySunElevation(
  settings: Pick<
    SceneSettings,
    'sun_from_time' | 'sun_datetime' | 'utc_offset_h' | 'geo_location' | 'sun_declination'
  >,
): number {
  if (settings.sun_from_time === 0) return settings.sun_declination;
  const [year = 2026, month = 6, day = 21, hour = 12, minute = 0] = settings.sun_datetime;
  const [latitude = 0, longitude = 0] = settings.geo_location;
  const elevation = solarPosition(
    { year, month, day, hour, minute },
    settings.utc_offset_h,
    latitude,
    longitude,
  ).elevation;
  return Number.isFinite(elevation) ? elevation : settings.sun_declination;
}

/**
 * The frame's physical sky, or null when the scene uses the slot sky or the
 * kernel tables are not ready yet. `classic` is the slot-sky lighting; the
 * physical lighting reddens the sun coefficient (and so the lit haze colours)
 * by the transmittance toward the sky's sun.
 */
export function physicalSkyFrame(
  settings: SceneSettings,
  cameraZ: number,
  tables: Uint16Array | null | undefined,
  classic: SkyLighting & { ambient: Rgb; haze: Rgb; skyHaze: Rgb },
): PhysicalSkyFrame | null {
  if (settings.sky_model !== 1 || !tables) return null;
  const params = atmosphereParams(settings.atmosphere);
  const altitude = skyAltitudeKm(cameraZ);
  const sun = skySunDirection(settings.sun_azimuth, skySunElevation(settings));
  const sunCoefficient = physicalSunCoefficient(classic.sun, params, altitude, sun[2]);
  return {
    tables,
    params,
    sun,
    altitude,
    mieTint: mieTint(classic.haze),
    physical: {
      sun: sunCoefficient,
      hazeLit: hazeLit(classic.haze, sunCoefficient, classic.ambient),
      skyHazeLit: hazeLit(classic.skyHaze, sunCoefficient, classic.ambient),
    },
    classic: { sun: classic.sun, hazeLit: classic.hazeLit, skyHazeLit: classic.skyHazeLit },
    sunVisible: sun[2] > -0.01,
  };
}

/**
 * Write the sky's per-frame uniforms (zeros when there is no physical sky;
 * flag-off programs never read them). `uSkyParams.y` is the linear-output
 * switch: 0 display-encodes the sky for the 8-bit path; a linear HDR target
 * with a resolve pass (R3a, `HDR_PIPELINE`) sets 1.
 */
export function setSkyUniforms(
  uniforms: UniformBlock,
  frame: PhysicalSkyFrame | null,
  plan: SkyPlan,
  linearOutput = false,
): void {
  if (!frame) {
    for (const name of ['uSkySun', 'uSkyAtmos', 'uSkyParams', 'uSkyTint', 'uSkyLayout']) {
      uniforms.setVec4(name, 0, 0, 0, 0);
    }
    return;
  }
  uniforms.setVec4('uSkySun', frame.sun[0], frame.sun[1], frame.sun[2], frame.altitude);
  uniforms.setVec4(
    'uSkyAtmos',
    frame.params.rayleighScale,
    frame.params.mieDensity,
    frame.params.mieG,
    frame.params.ozoneScale,
  );
  uniforms.setVec4(
    'uSkyParams',
    SKY_RADIANCE_SCALE,
    linearOutput ? 1 : 0,
    plan.luts ? 1 : 0,
    AERIAL_VOLUME_RANGE_KM,
  );
  uniforms.setVec4('uSkyTint', frame.mieTint[0], frame.mieTint[1], frame.mieTint[2], 0);
  uniforms.setVec4(
    'uSkyLayout',
    plan.skyViewWidth,
    plan.skyViewHeight,
    plan.aerialSlices,
    AERIAL_SLICE_SIZE,
  );
}

/** The key the GPU tables are re-rendered on. */
export function skyFrameKey(frame: PhysicalSkyFrame, plan: SkyPlan): string {
  return JSON.stringify([frame.sun, frame.altitude, frame.params, frame.mieTint, plan]);
}

let tierOverride: QualityTier | null = null;

/**
 * Force the sky's tier (dev/test only: the browser test bridge uses it to
 * exercise the low-tier fallback on a high-tier device). `null` restores the
 * device's own tier.
 */
export function setSkyTierOverride(tier: QualityTier | null): void {
  tierOverride = tier;
}

/** The plan for a device, honouring the test override. */
export function devicePlan(tier: QualityTier, halfFloatRenderable: boolean): SkyPlan {
  return skyPlan(tierOverride ?? tier, halfFloatRenderable);
}

/** The frame values the GPU tables depend on (and the uniforms already uploaded). */
export interface SkyAtlasInputs {
  /** The kernel `sky_luts` output: transmittance then multi-scatter, RGBA halves. */
  tables: Uint16Array;
  /** A key that changes when the GPU tables must be re-rendered. */
  frameKey: string;
}

function createHalfTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) throw new Error('cannot create the sky atlas');
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

export class SkyAtlas {
  private readonly gl: WebGL2RenderingContext;
  private source: WebGLTexture | null = null;
  private atlas: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private plan: SkyPlan | null = null;
  private tables: Uint16Array | null = null;
  private frameKey: string | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** The plan the atlas is currently built for (null before the first `prepare`). */
  get currentPlan(): SkyPlan | null {
    return this.plan;
  }

  /**
   * Make the atlas match `inputs` under `plan`: (re)allocate, upload the
   * kernel tables when they changed, and re-render the GPU tables when the
   * frame key changed. The per-frame uniform block must already hold this
   * frame's sky values. Leaves the framebuffer binding to the caller (it
   * re-binds its target afterwards) and returns true when it drew.
   */
  prepare(programs: ProgramCache, plan: SkyPlan, inputs: SkyAtlasInputs): boolean {
    const gl = this.gl;
    if (
      !this.plan ||
      this.plan.atlasWidth !== plan.atlasWidth ||
      this.plan.atlasHeight !== plan.atlasHeight ||
      this.plan.luts !== plan.luts
    ) {
      this.release();
      this.source = createHalfTexture(gl, SKY_SOURCE_WIDTH, SKY_SOURCE_HEIGHT);
      this.atlas = createHalfTexture(gl, plan.atlasWidth, plan.atlasHeight);
      this.tables = null;
      this.frameKey = null;
    }
    this.plan = plan;
    if (inputs.tables !== this.tables) {
      for (const texture of [this.source!, this.atlas!]) this.uploadTables(texture, inputs.tables);
      this.tables = inputs.tables;
      this.frameKey = null;
    }
    if (!plan.luts || inputs.frameKey === this.frameKey) return false;
    this.renderTables(programs, plan);
    this.frameKey = inputs.frameKey;
    return true;
  }

  /** Bind the atlas on the sky unit for the frame's lit passes. */
  bind(): void {
    const gl = this.gl;
    if (!this.atlas) return;
    gl.activeTexture(gl.TEXTURE0 + SKY_ATLAS_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    gl.activeTexture(gl.TEXTURE0);
  }

  private uploadTables(texture: WebGLTexture, tables: Uint16Array): void {
    const gl = this.gl;
    const split = TRANSMITTANCE_WIDTH * TRANSMITTANCE_HEIGHT * 4;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      TRANSMITTANCE_WIDTH,
      TRANSMITTANCE_HEIGHT,
      gl.RGBA,
      gl.HALF_FLOAT,
      tables.subarray(0, split),
    );
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      ATLAS_MULTI_SCATTER_ORIGIN[0],
      ATLAS_MULTI_SCATTER_ORIGIN[1],
      MULTI_SCATTER_SIZE,
      MULTI_SCATTER_SIZE,
      gl.RGBA,
      gl.HALF_FLOAT,
      tables.subarray(split, split + MULTI_SCATTER_SIZE * MULTI_SCATTER_SIZE * 4),
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  private renderTables(programs: ProgramCache, plan: SkyPlan): void {
    const gl = this.gl;
    if (!this.framebuffer) {
      this.framebuffer = gl.createFramebuffer();
      this.vao = gl.createVertexArray();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.atlas, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    // The passes read the kernel tables from the source texture on the sky unit.
    gl.activeTexture(gl.TEXTURE0 + SKY_ATLAS_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.activeTexture(gl.TEXTURE0);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.bindVertexArray(this.vao);
    const defines = { PHYSICAL_SKY: 1 };
    const skyView = programs.get('sky-view', SKY_LUT_VERTEX, SKY_VIEW_FRAGMENT, defines);
    skyView.use();
    gl.viewport(
      ATLAS_SKY_VIEW_ORIGIN[0],
      ATLAS_SKY_VIEW_ORIGIN[1],
      plan.skyViewWidth,
      plan.skyViewHeight,
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const aerial = programs.get('sky-aerial', SKY_LUT_VERTEX, AERIAL_VOLUME_FRAGMENT, defines);
    aerial.use();
    gl.viewport(
      ATLAS_AERIAL_ORIGIN[0],
      ATLAS_AERIAL_ORIGIN[1],
      plan.aerialSlices * AERIAL_SLICE_SIZE,
      AERIAL_SLICE_SIZE,
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    // Detach so the atlas is never both a render target and a sampled texture.
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private release(): void {
    const gl = this.gl;
    if (this.source) gl.deleteTexture(this.source);
    if (this.atlas) gl.deleteTexture(this.atlas);
    this.source = null;
    this.atlas = null;
  }

  dispose(): void {
    const gl = this.gl;
    this.release();
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.framebuffer = null;
    this.vao = null;
    this.plan = null;
  }
}
