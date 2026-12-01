/**
 * The house pass: instanced draws of the kernel's unit templates.
 *
 * `objects::templates` builds one unit house per code (box or gabled, rule 4)
 * and the kernel's instance records carry the prologue's `(x, y, z)` base and
 * `(a, b, h)` scale (rule 3), so the renderer draws four `drawElementsInstanced`
 * calls at most — one per house code that has instances on the grid.
 *
 * The pass is **z-buffered**, unlike the renderer's painter order (rule 8): the
 * faces are depth-tested and back-face culled from the kernel's CCW-from-outside
 * winding, so a house can be hidden by terrain in front of it and its own faces
 * never bleed. The renderer's
 * per-cell camera-side face cull is exactly what the winding test keeps, since
 * a house is convex.
 *
 * **Rotation (Enhanced-only).** The document's `SceneObject.rotation`
 * reaches this pass as one angle per instance (`HouseLayer.rotations`) and is
 * applied as a per-instance transform of the unit template about the house's
 * vertical axis through its footprint centre — no kernel geometry change, so
 * the kernel's record stride is untouched. The identity (0°) is exactly the
 * unrotated draw: the attribute is `(cos, sin) = (1, 0)` and the shader's `if`
 * takes the unrotated branch. There is no `RenderMode` here (the renderer's
 * `drawHouses` does not take one), so **Classic is protected by the data**:
 * every authoring path writes rotation 0 (a map click, a `.V4S` import — that
 * format has no rotation field), and only the Placement screen's Enhanced-only
 * field ever writes anything else. A Classic/Enhanced mode switch must hide
 * that field in Classic (or zero the layer's rotations) — docs/architecture.md
 * rule 10.
 *
 * Culling: a house is one point plus a radius (its half-extents), tested against
 * the frustum planes when the caller has them and against the forward vector
 * otherwise, plus the scene's RenderRange window on the cell distance and the
 * bounding box on the house's cell (the renderer's per-cell gate, objects.md
 * rules 4 and 8; terrain.md rule 4's R6 paragraph). The radius is
 * rotation-invariant (`hypot(a, b, h)` covers the rotated footprint's diagonal)
 * and the centre does not move, so a rotated house is culled like an unrotated
 * one.
 */
import { cellInRenderBox, inRenderRange, type CellBox } from './renderRange';
import type { Vec3 } from './camera';
import type { Program } from './gpu/program';

import { HOUSE_INSTANCE_STRIDE, type HouseLayer } from '@/scene/houseLayer';

/** Floats per template vertex: `x, y, z, nx, ny, nz, face, u, v`. */
export const HOUSE_VERTEX_FLOATS = 9;
/** Floats per instance rotation attribute: `cos, sin`. */
export const HOUSE_ROTATION_FLOATS = 2;
/** The template file version `objects::pack_templates` writes. */
const TEMPLATE_VERSION = 1;

/** A rotation as the shader takes it: `[cos θ, sin θ]` about +z, degrees CCW. */
export type HouseRotation = readonly [number, number];

/** The unrotated house: the shader's identity branch. */
export const HOUSE_ROTATION_IDENTITY: HouseRotation = [1, 0];

/**
 * The cos/sin pair for a rotation in degrees. Quarter turns are snapped to
 * exact values, so 0° is bit-for-bit the identity the shader tests and 90°
 * costs no precision; other angles are the ordinary `Math.cos`/`Math.sin`.
 */
export function rotationCosSin(degrees: number): HouseRotation {
  const radians = (degrees * Math.PI) / 180;
  const snap = (value: number): number =>
    Math.abs(value) < 1e-12 ? 0 : Math.abs(Math.abs(value) - 1) < 1e-12 ? Math.sign(value) : value;
  return [snap(Math.cos(radians)), snap(Math.sin(radians))];
}

/**
 * Rotate a point given relative to the house's footprint centre about its
 * vertical axis — the CPU twin of the vertex shader's expression, used by the
 * tests and as the reference for the shader.
 */
export function rotateHouseOffset(offset: Vec3, rotation: HouseRotation): Vec3 {
  const [cos, sin] = rotation;
  return [offset[0] * cos - offset[1] * sin, offset[0] * sin + offset[1] * cos, offset[2]];
}

/** One parsed house template: one code's unit geometry. */
export interface ParsedHouseTemplate {
  code: number;
  gable: boolean;
  vertexCount: number;
  indexCount: number;
  /** Interleaved `HOUSE_VERTEX_FLOATS` per vertex. */
  vertices: Float32Array;
  indices: Uint32Array;
}

/** Parse the kernel's packed house template buffer (`pack_templates`). */
export function parseHouseTemplates(packed: Float32Array): ParsedHouseTemplate[] {
  if (packed.length < 2 || packed[0] !== TEMPLATE_VERSION) return [];
  const count = packed[1]!;
  const out: ParsedHouseTemplate[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const code = packed[offset]!;
    const gable = packed[offset + 1]! !== 0;
    const vertexCount = packed[offset + 2]!;
    const indexCount = packed[offset + 3]!;
    offset += 4;
    const vertices = packed.slice(offset, offset + vertexCount * HOUSE_VERTEX_FLOATS);
    offset += vertexCount * HOUSE_VERTEX_FLOATS;
    const indices = Uint32Array.from(packed.subarray(offset, offset + indexCount));
    offset += indexCount;
    out.push({ code, gable, vertexCount, indexCount, vertices, indices });
  }
  return out;
}

/** One template, ready for the GPU. */
interface GpuHouseTemplate {
  code: number;
  gable: boolean;
  indexCount: number;
  vao: WebGLVertexArrayObject | null;
  vertexBuffer: WebGLBuffer | null;
  indexBuffer: WebGLBuffer | null;
  instanceBuffer: WebGLBuffer | null;
  /** Capacity of the instance buffer, in instances. */
  instanceCapacity: number;
  /** Per-instance `(cos, sin)` rotations, one pair per instance. */
  rotationBuffer: WebGLBuffer | null;
  /** Capacity of the rotation buffer, in instances. */
  rotationCapacity: number;
  /** Instances uploaded for the current frame (redrawn while the key holds). */
  drawCount: number;
}

/** A template's GL object handles, complete or partially created. */
type HouseTemplateObjects = Pick<
  GpuHouseTemplate,
  'vao' | 'vertexBuffer' | 'indexBuffer' | 'instanceBuffer' | 'rotationBuffer'
>;

/** Delete a partially created template's GL objects (a creation/upload failed). */
function deleteHouseTemplateObjects(
  gl: WebGL2RenderingContext,
  objects: HouseTemplateObjects,
): void {
  if (objects.vao) gl.deleteVertexArray(objects.vao);
  if (objects.vertexBuffer) gl.deleteBuffer(objects.vertexBuffer);
  if (objects.indexBuffer) gl.deleteBuffer(objects.indexBuffer);
  if (objects.instanceBuffer) gl.deleteBuffer(objects.instanceBuffer);
  if (objects.rotationBuffer) gl.deleteBuffer(objects.rotationBuffer);
}

/**
 * Build one template's VAO and buffers. Returns null (after deleting whatever
 * it managed to create) when the driver refuses an object, and deletes them
 * before rethrowing when an upload throws — skipping the template at the call
 * site must not leak the attempt's VAO/buffers.
 */
function createHouseTemplate(
  gl: WebGL2RenderingContext,
  template: ParsedHouseTemplate,
): GpuHouseTemplate | null {
  const objects: HouseTemplateObjects = {
    vao: gl.createVertexArray(),
    vertexBuffer: gl.createBuffer(),
    indexBuffer: gl.createBuffer(),
    instanceBuffer: gl.createBuffer(),
    rotationBuffer: gl.createBuffer(),
  };
  if (
    !objects.vao ||
    !objects.vertexBuffer ||
    !objects.indexBuffer ||
    !objects.instanceBuffer ||
    !objects.rotationBuffer
  ) {
    deleteHouseTemplateObjects(gl, objects);
    return null;
  }
  const capacity = 64;
  try {
    gl.bindVertexArray(objects.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, objects.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, template.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, objects.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, template.indices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, objects.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, capacity * HOUSE_INSTANCE_STRIDE * 4, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, objects.rotationBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, capacity * HOUSE_ROTATION_FLOATS * 4, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);
  } catch (error) {
    gl.bindVertexArray(null);
    deleteHouseTemplateObjects(gl, objects);
    throw error;
  }
  return {
    code: template.code,
    gable: template.gable,
    indexCount: template.indexCount,
    vao: objects.vao,
    vertexBuffer: objects.vertexBuffer,
    indexBuffer: objects.indexBuffer,
    instanceBuffer: objects.instanceBuffer,
    instanceCapacity: capacity,
    rotationBuffer: objects.rotationBuffer,
    rotationCapacity: capacity,
    drawCount: 0,
  };
}

/** What one frame's house draw needs. */
export interface HouseDrawOptions {
  /**
   * Cull and upload the instance buffers but issue no draw call: the shadow
   * depth pass prepares the frame this way and the lit pass redraws the same
   * buffers (`reused`).
   */
  skipDraw?: boolean;
}

export interface HouseDrawParams {
  camera: Vec3;
  /** Unit forward vector (behind-camera culling when no planes are given). */
  forward: Vec3;
  /** The view frustum (`frustumPlanes`, 6 normalised planes); optional. */
  planes?: Float32Array;
  /** The LOD's lens factor (`focal_mm/16`) and the frame's larger dimension. */
  focal: number;
  maxdim: number;
  /** The scene's RenderRange window (0 = every cell). */
  renderRange: number;
  /**
   * The scene's bounding box (`[on, x0, y0, x1, y1]`, half-open cells) and the
   * grid spacing that recovers a house's cell from its centre (terrain.md rule
   * 4, R6). Omitted = the box off, which is the pre-R6 behaviour.
   */
  bbox?: CellBox;
  gridDx?: number;
  gridDy?: number;
}

export interface HouseDrawStats {
  instances: number;
  triangles: number;
  drawCalls: number;
  /** Instances per house code, for the debug global. */
  codes: Record<number, number>;
  /** True when the previous frame's instance buffers were reused as-is. */
  reused: boolean;
}

/** The template vertex's attributes: name, float count, byte offset. */
const HOUSE_VERTEX_ATTRIBUTES = [
  ['aLocal', 3, 0],
  ['aNormal', 3, 12],
  ['aFace', 1, 24],
  ['aUv', 2, 28],
] as const;

/** The instance record's attributes (`HOUSE_INSTANCE_STRIDE` floats a house). */
const HOUSE_INSTANCE_ATTRIBUTES = [
  ['aBase', 3, 0],
  ['aScale', 3, 12],
  ['aCode', 1, 24],
  ['aJitter', 3, 28],
] as const;

/** The instanced house pass: owns one VAO per house code. */
export class HouseRenderer {
  private readonly gl: WebGL2RenderingContext;
  private templates: GpuHouseTemplate[] = [];
  /** The template set the VAOs were built for (the kernel's packed buffer). */
  private templateKey = '';
  /** The program the VAOs' attribute locations belong to. */
  private programKey = '';
  /** The attribute locations the VAOs currently enable (the last bound program's). */
  private enabledLocations: number[] = [];
  /** What decided the uploaded instances; equal → redraw without CPU work. */
  private frameKey = '';
  private lastStats: HouseDrawStats | null = null;
  /**
   * The layer the uploaded instance buffers were built from. A new layer (a
   * placement edit) invalidates the frame key even when the camera did not
   * move, so a house added to a still scene appears on the next draw.
   */
  private frameLayer: HouseLayer | null = null;
  /** Per-frame instance scratch, grown on demand. */
  private scratch = new Float32Array(0);
  /** Per-frame `(cos, sin)` scratch, one pair per kept instance. */
  private rotationScratch = new Float32Array(0);
  private codeCounts = new Map<number, number>();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  /** Upload a new template set; a no-op when it is the same buffer. */
  setTemplates(packed: Float32Array, key: string): void {
    if (key === this.templateKey && this.templates.length > 0) return;
    this.templateKey = key;
    this.programKey = '';
    this.frameKey = '';
    this.disposeTemplates();
    const gl = this.gl;
    for (const template of parseHouseTemplates(packed)) {
      const gpu = createHouseTemplate(gl, template);
      if (!gpu) continue;
      this.templates.push(gpu);
    }
  }

  /** Draw every visible house; returns the counters the status bar reports. */
  draw(
    program: Program,
    layer: HouseLayer | null,
    params: HouseDrawParams,
    options: HouseDrawOptions = {},
  ): HouseDrawStats {
    const skipDraw = options.skipDraw === true;
    const stats: HouseDrawStats = {
      instances: 0,
      triangles: 0,
      drawCalls: 0,
      codes: {},
      reused: false,
    };
    if (!layer || layer.count === 0 || this.templates.length === 0) return stats;
    const gl = this.gl;
    if (this.programKey !== program.key) {
      // Only the VAO's attribute locations are program-dependent: the instance
      // buffers are shared with the shadow pass's depth program.
      this.programKey = program.key;
      this.bindAttributes(program);
    }

    if (layer !== this.frameLayer) {
      this.frameLayer = layer;
      this.frameKey = '';
    }
    const frameKey = JSON.stringify([
      params.camera,
      params.forward,
      params.planes ? Array.from(params.planes) : null,
      params.focal,
      params.maxdim,
      params.renderRange,
      params.bbox ?? null,
      params.gridDx ?? null,
      params.gridDy ?? null,
    ]);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(gl.CCW);
    gl.cullFace(gl.BACK);
    gl.disable(gl.BLEND);

    if (frameKey === this.frameKey && this.lastStats) {
      if (!skipDraw) this.drawUploaded(program);
      return { ...this.lastStats, reused: true };
    }

    // 1. Cull, then bucket the survivors by house code.
    const stride = HOUSE_INSTANCE_STRIDE;
    const records = layer.instances;
    const counts = this.codeCounts;
    counts.clear();
    if (this.scratch.length < layer.count * stride) {
      this.scratch = new Float32Array(layer.count * stride * 2);
    }
    const scratch = this.scratch;
    // The per-instance rotations. A layer whose list does not match its
    // instance count is drawn unrotated (the kernel/filter drift guard).
    const rotations = layer.rotations.length === layer.count ? layer.rotations : null;
    if (this.rotationScratch.length < layer.count * HOUSE_ROTATION_FLOATS) {
      this.rotationScratch = new Float32Array(layer.count * HOUSE_ROTATION_FLOATS);
    }
    const rotationScratch = this.rotationScratch;
    let kept = 0;
    for (let index = 0; index < layer.count; index += 1) {
      const base = index * stride;
      const x = records[base]!;
      const y = records[base + 1]!;
      const z = records[base + 2]!;
      const a = records[base + 3]!;
      const b = records[base + 4]!;
      const h = records[base + 5]!;
      // The house's bounding sphere: centred on the box centre, sized to the
      // gable ridge (1.5h) which is the tallest part of either shape.
      const cx = x;
      const cy = y;
      const cz = z + h * 0.5;
      const radius = Math.hypot(a, b, h) + 1;
      const dx = cx - params.camera[0];
      const dy = cy - params.camera[1];
      const dz = cz - params.camera[2];
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      // The bounding box (R6): the renderer's sweep extents restrict the box's
      // cells, so a house whose cell starts outside it is not emitted. A house
      // sits at its cell centre with no jitter, so the cell is recovered from
      // the centre (`x = ftol(col·dx + dx/2)`, rule 3).
      const bbox = params.bbox;
      const gridDx = params.gridDx;
      const gridDy = params.gridDy;
      if (bbox && bbox[0] !== 0 && gridDx && gridDy) {
        const col = Math.round((x - gridDx / 2) / gridDx);
        const row = Math.round((y - gridDy / 2) / gridDy);
        if (!cellInRenderBox(bbox, col, row)) continue;
      }
      // The renderer's per-cell gate (objects.md rule 8): the whole house is
      // skipped when its cell is outside the RenderRange window.
      if (!inRenderRange(params.renderRange, distance)) continue;
      if (params.planes) {
        let inside = true;
        for (let p = 0; p < 24; p += 4) {
          if (
            params.planes[p]! * cx +
              params.planes[p + 1]! * cy +
              params.planes[p + 2]! * cz +
              params.planes[p + 3]! <
            -radius
          ) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
      } else if (
        dx * params.forward[0] + dy * params.forward[1] + dz * params.forward[2] <=
        -radius
      ) {
        continue;
      }
      const code = Math.round(records[base + 6]!);
      counts.set(code, (counts.get(code) ?? 0) + 1);
      scratch.set(records.subarray(base, base + stride), kept * stride);
      const [cos, sin] = rotations ? rotationCosSin(rotations[index]!) : HOUSE_ROTATION_IDENTITY;
      rotationScratch[kept * HOUSE_ROTATION_FLOATS] = cos;
      rotationScratch[kept * HOUSE_ROTATION_FLOATS + 1] = sin;
      kept += 1;
    }
    if (kept === 0) {
      gl.bindVertexArray(null);
      // Nothing survived the cull: no template may replay the previous
      // frame's instance count on a reused frame key.
      for (const t of this.templates) t.drawCount = 0;
      this.frameKey = frameKey;
      this.lastStats = { ...stats };
      return stats;
    }

    // 2. Pack each code's instances (and their rotation pairs) contiguously,
    // one draw per code. `offsets` is in instances.
    const offsets = new Map<number, number>();
    let running = 0;
    for (const template of this.templates) {
      offsets.set(template.code, running);
      running += counts.get(template.code) ?? 0;
    }
    const packed = new Float32Array(running * stride);
    const packedRotations = new Float32Array(running * HOUSE_ROTATION_FLOATS);
    for (let index = 0; index < packedRotations.length; index += HOUSE_ROTATION_FLOATS) {
      packedRotations[index] = 1;
    }
    const cursor = new Map(offsets);
    for (let index = 0; index < kept; index += 1) {
      const code = Math.round(scratch[index * stride + 6]!);
      const target = cursor.get(code);
      if (target === undefined) continue;
      cursor.set(code, target + 1);
      packed.set(scratch.subarray(index * stride, (index + 1) * stride), target * stride);
      packedRotations[target * HOUSE_ROTATION_FLOATS] =
        rotationScratch[index * HOUSE_ROTATION_FLOATS]!;
      packedRotations[target * HOUSE_ROTATION_FLOATS + 1] =
        rotationScratch[index * HOUSE_ROTATION_FLOATS + 1]!;
    }

    // 3. Upload and draw.
    for (const template of this.templates) {
      const n = counts.get(template.code) ?? 0;
      template.drawCount = n;
      if (n === 0) continue;
      gl.bindVertexArray(template.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, template.instanceBuffer);
      if (template.instanceCapacity < n) {
        template.instanceCapacity = Math.max(n, template.instanceCapacity * 2);
        gl.bufferData(gl.ARRAY_BUFFER, template.instanceCapacity * stride * 4, gl.DYNAMIC_DRAW);
      }
      const from = offsets.get(template.code)!;
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, packed.subarray(from * stride, (from + n) * stride));
      gl.bindBuffer(gl.ARRAY_BUFFER, template.rotationBuffer);
      if (template.rotationCapacity < n) {
        template.rotationCapacity = Math.max(n, template.rotationCapacity * 2);
        gl.bufferData(
          gl.ARRAY_BUFFER,
          template.rotationCapacity * HOUSE_ROTATION_FLOATS * 4,
          gl.DYNAMIC_DRAW,
        );
      }
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        0,
        packedRotations.subarray(from * HOUSE_ROTATION_FLOATS, (from + n) * HOUSE_ROTATION_FLOATS),
      );
      stats.codes[template.code] = n;
      stats.instances += n;
      stats.triangles += (template.indexCount / 3) * n;
      stats.drawCalls += 1;
    }
    gl.bindVertexArray(null);
    this.frameKey = frameKey;
    this.lastStats = { ...stats, codes: { ...stats.codes } };
    if (!skipDraw) this.drawUploaded(program);
    return stats;
  }

  /**
   * Draw the instance buffers the last `draw` uploaded, under `program` (the
   * lit pass and the shadow depth pass both call it).
   */
  drawUploaded(program: Program): void {
    if (this.templates.length === 0) return;
    const gl = this.gl;
    for (const template of this.templates) {
      if (template.drawCount === 0) continue;
      this.bindTemplateUniforms(program, template);
      gl.bindVertexArray(template.vao);
      gl.drawElementsInstanced(
        gl.TRIANGLES,
        template.indexCount,
        gl.UNSIGNED_INT,
        0,
        template.drawCount,
      );
    }
    gl.bindVertexArray(null);
  }

  /** The gable flag is the only per-template uniform (rule 6's face extents). */
  private bindTemplateUniforms(program: Program, template: GpuHouseTemplate): void {
    this.gl.uniform1f(program.uniform('uGable'), template.gable ? 1 : 0);
  }

  /** Bind the template and instance attributes to the program's locations. */
  private bindAttributes(program: Program): void {
    const gl = this.gl;
    const locate = (attributes: readonly (readonly [string, number, number])[]) =>
      attributes.map(([name, size, offset]) => [program.attribute(name), size, offset] as const);
    const perVertex = locate(HOUSE_VERTEX_ATTRIBUTES);
    const perInstance = locate(HOUSE_INSTANCE_ATTRIBUTES);
    const rotation = program.attribute('aRot');
    const vertexStride = HOUSE_VERTEX_FLOATS * 4;
    const instanceStride = HOUSE_INSTANCE_STRIDE * 4;
    // The lit and depth programs need not agree on locations (see
    // `Trees.bindAttributes`): disable the previous program's leftovers and
    // reset the per-vertex divisors, or a stale instanced slot drops the draw.
    const used = new Set(
      [...perVertex, ...perInstance, [rotation] as const]
        .map(([location]) => location)
        .filter((l) => l >= 0),
    );
    const stale = this.enabledLocations.filter((location) => !used.has(location));
    this.enabledLocations = [...used];
    for (const template of this.templates) {
      gl.bindVertexArray(template.vao);
      for (const location of stale) gl.disableVertexAttribArray(location);
      gl.bindBuffer(gl.ARRAY_BUFFER, template.vertexBuffer);
      for (const [location, size, offset] of perVertex) {
        if (location < 0) continue;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, vertexStride, offset);
        gl.vertexAttribDivisor(location, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, template.instanceBuffer);
      for (const [location, size, offset] of perInstance) {
        if (location < 0) continue;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, gl.FLOAT, false, instanceStride, offset);
        gl.vertexAttribDivisor(location, 1);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, template.rotationBuffer);
      if (rotation >= 0) {
        gl.enableVertexAttribArray(rotation);
        gl.vertexAttribPointer(rotation, 2, gl.FLOAT, false, HOUSE_ROTATION_FLOATS * 4, 0);
        gl.vertexAttribDivisor(rotation, 1);
      }
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    this.disposeTemplates();
  }

  private disposeTemplates(): void {
    const gl = this.gl;
    for (const template of this.templates) {
      if (template.vao) gl.deleteVertexArray(template.vao);
      if (template.vertexBuffer) gl.deleteBuffer(template.vertexBuffer);
      if (template.indexBuffer) gl.deleteBuffer(template.indexBuffer);
      if (template.instanceBuffer) gl.deleteBuffer(template.instanceBuffer);
      if (template.rotationBuffer) gl.deleteBuffer(template.rotationBuffer);
    }
    this.templates = [];
    this.lastStats = null;
    this.frameKey = '';
  }
}
