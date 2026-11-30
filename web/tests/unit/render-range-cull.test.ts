/**
 * RenderRange and the bounding box are per **cell**, not per 64×64 chunk
 * (docs/architecture.md rule 4, row R6).
 *
 * The renderer's sweep tests every cell before drawing it. VistaScape's adaptive
 * detail mesh already did the same while it built, but the coarse chunk mesh
 * (the preview before its detail mesh is ready, and any uncoloured final
 * render) drew or skipped a whole chunk: a chunk straddling the range boundary
 * was drawn whole or dropped whole, so the visible edge followed the chunk
 * grid. The coarse mesh is one shared 65×65 vertex buffer per chunk — a shared
 * vertex cannot be collapsed per cell — so the cell gate lives in the fragment
 * shader (`RENDER_RANGE_GLSL`), and `visibleChunks` is only a conservative
 * pre-pass.
 *
 * These tests pin the three parts:
 *
 *  - the pure window/distance predicate (`renderRange.ts`) and its boundary
 *    behaviour, including a cell exactly on the limit;
 *  - a synthetic grid's visible-cell count for a far limit and for a near cull,
 *    so the metric (camera → the cell's `(col,row)` corner, never the cell
 *    centre) is fixed;
 *  - the chunk pre-pass: a chunk is kept whenever any of its cells is visible,
 *    which is the property that makes it safe to keep as the cheap test — and
 *    it is the one a near-corner-only chunk test violated for a near cull;
 *  - the bounding box's half-open cell interval, at the box edges;
 *  - the shader source: both coarse-fragment variants carry the cell gate, and
 *    it is compiled out for the adaptive mesh.
 */
import { describe, expect, it } from 'vitest';

import {
  aabbFarDistance,
  aabbNearDistance,
  cellInRenderBox,
  cellInSceneGate,
  cellRenderDistance,
  cellVisibilityMask,
  chunkInRenderBox,
  chunkInRenderRange,
  inRenderRange,
  type CellBox,
} from '@/render/renderRange';
import {
  RENDER_RANGE_GLSL,
  TERRAIN_COLOR_FRAGMENT,
  TERRAIN_FRAGMENT,
} from '@/render/shaders/terrain';
import type { Vec3 } from '@/render/camera';

const CAMERA: Vec3 = [240, 240, 300];
const DX = 30;
const DY = 30;

/** The RenderRange distance of a flat grid's cell: its `(col,row)` corner. */
function cellDistance(col: number, row: number, z = 0): number {
  return cellRenderDistance(CAMERA, col * DX, row * DY, z);
}

/** The cells of a `cells`² flat grid the window keeps. */
function visibleCells(range: number, cells = 16): [number, number][] {
  const out: [number, number][] = [];
  for (let row = 0; row < cells; row += 1) {
    for (let col = 0; col < cells; col += 1) {
      if (inRenderRange(range, cellDistance(col, row))) out.push([col, row]);
    }
  }
  return out;
}

describe('the RenderRange window', () => {
  it('keeps every distance when it is off', () => {
    for (const d of [0, 1, 1e6]) expect(inRenderRange(0, d)).toBe(true);
  });

  it('keeps distances up to a positive far limit, boundary included', () => {
    expect(inRenderRange(100, 99.999)).toBe(true);
    expect(inRenderRange(100, 100)).toBe(true);
    expect(inRenderRange(100, 100.001)).toBe(false);
  });

  it('keeps distances beyond the negative near cull, boundary included', () => {
    expect(inRenderRange(-100, 100.001)).toBe(true);
    expect(inRenderRange(-100, 100)).toBe(true);
    expect(inRenderRange(-100, 99.999)).toBe(false);
  });

  it('treats |range| < 1 as a limit on neither side', () => {
    for (const range of [0.5, -0.5]) {
      for (const d of [0, 1, 1e6]) expect(inRenderRange(range, d)).toBe(true);
    }
  });

  it('measures a cell from its (col,row) corner, not its centre', () => {
    // A 30 m cell: the corner is at the lattice point, the centre half a cell on.
    const corner = cellDistance(4, 4);
    const centre = cellRenderDistance(CAMERA, 4.5 * DX, 4.5 * DY, 0);
    expect(corner).not.toBeCloseTo(centre, 6);
    expect(corner).toBeCloseTo(Math.hypot(4 * DX - 240, 4 * DY - 240, -300), 9);
  });
});

describe('per-cell visibility on a synthetic grid', () => {
  // Camera [240, 240, 300] over a 16×16 grid of 30 m cells at elevation 0.
  // A far limit of 300 m keeps exactly the cell at (8,8): its corner is
  // 300.000 m away, so the boundary is inside the window.
  it('follows a far limit circle at cell resolution', () => {
    expect(visibleCells(300)).toEqual([[8, 8]]);
    // The 420 m limit is a disc, clipped by the grid's 0..15 corner range.
    expect(visibleCells(420)).toHaveLength(243);
    expect(visibleCells(420)).toContainEqual([8, 8]);
    expect(visibleCells(420)).not.toContainEqual([0, 0]);
  });

  it('keeps the far cells for a near cull', () => {
    const cells = visibleCells(-400);
    expect(cells).toHaveLength(29);
    expect(cells).toContainEqual([15, 15]);
    expect(cells).not.toContainEqual([8, 8]);
  });

  it('the chunk pre-pass keeps every chunk that still holds a visible cell', () => {
    const chunk = 8;
    const cells = 16;
    for (const range of [300, 420, -400]) {
      const visible = visibleCells(range);
      let mixed = 0;
      for (let cy = 0; cy < cells; cy += chunk) {
        for (let cx = 0; cx < cells; cx += chunk) {
          const min: Vec3 = [cx * DX, cy * DY, 0];
          const max: Vec3 = [Math.min(cx + chunk, cells) * DX, Math.min(cy + chunk, cells) * DY, 0];
          const inside = visible.filter(
            ([col, row]) => col >= cx && col < cx + chunk && row >= cy && row < cy + chunk,
          );
          if (!chunkInRenderRange(range, CAMERA, min, max)) {
            // Never dropped a chunk that holds a visible cell.
            expect(inside).toEqual([]);
          }
          if (inside.length > 0 && inside.length < chunk * chunk) mixed += 1;
        }
      }
      // The test is not vacuous: at least one chunk is only partly visible, the
      // case the old whole-chunk cull got wrong in one direction or the other.
      expect(mixed).toBeGreaterThan(0);
    }
  });

  it('a near cull must use the chunk’s far corner, not its near corner', () => {
    // The chunk over cells 8..15: its nearest point is 300 m below the camera
    // (inside the 400 m near cull), but cell (15,15) is 423 m away and visible.
    const min: Vec3 = [8 * DX, 8 * DY, 0];
    const max: Vec3 = [16 * DX, 16 * DY, 0];
    expect(aabbNearDistance(CAMERA, min, max)).toBeCloseTo(300, 9);
    expect(aabbFarDistance(CAMERA, min, max)).toBeGreaterThan(400);
    // The old chunk test (near corner only) dropped it; the pre-pass keeps it.
    expect(inRenderRange(-400, aabbNearDistance(CAMERA, min, max))).toBe(false);
    expect(chunkInRenderRange(-400, CAMERA, min, max)).toBe(true);
    expect(visibleCells(-400)).toContainEqual([15, 15]);
  });

  it('a far limit only drops a chunk whose nearest point is outside it', () => {
    const min: Vec3 = [8 * DX, 8 * DY, 0];
    const max: Vec3 = [16 * DX, 16 * DY, 0];
    expect(chunkInRenderRange(299, CAMERA, min, max)).toBe(false);
    expect(chunkInRenderRange(300, CAMERA, min, max)).toBe(true);
  });
});

describe('the per-cell object gate', () => {
  const GRID = {
    width: 16,
    height: 16,
    data: new Int16Array(18 * 18),
  };

  it('keeps every cell when the range is off and the box is off', () => {
    for (const [col, row] of [
      [0, 0],
      [8, 8],
      [16, 16],
    ] as const) {
      expect(cellInRenderBox([0, 0, 0, 0, 0], col, row)).toBe(true);
      expect(cellInSceneGate(0, [0, 0, 0, 0, 0], CAMERA, col, row, DX, DY, 0)).toBe(true);
    }
    // The mask built for the off state is all-visible, so the passes can keep
    // it out of the frame key only by passing null (the renderer's choice).
    const mask = cellVisibilityMask(0, [0, 0, 0, 0, 0], CAMERA, GRID, DX, DY, 1);
    expect(mask.cols).toBe(GRID.width + 1);
    expect(mask.rows).toBe(GRID.height + 1);
    expect(mask.visible.every((byte) => byte === 1)).toBe(true);
  });

  it('tests the half-open box per cell, with sorted corners', () => {
    const box: CellBox = [1, 1, 2, 5, 6];
    expect(cellInRenderBox(box, 1, 2)).toBe(true);
    expect(cellInRenderBox(box, 4, 5)).toBe(true);
    expect(cellInRenderBox(box, 0, 2)).toBe(false);
    expect(cellInRenderBox(box, 1, 1)).toBe(false);
    expect(cellInRenderBox(box, 5, 2)).toBe(false);
    expect(cellInRenderBox(box, 1, 6)).toBe(false);
    // The box alone gates the cell even when the range is off.
    expect(cellInSceneGate(0, box, CAMERA, 1, 2, DX, DY, 0)).toBe(true);
    expect(cellInSceneGate(0, box, CAMERA, 5, 2, DX, DY, 0)).toBe(false);
  });

  it('uses the terrain corner metric, boundary inclusive', () => {
    // Cell (8,8)'s corner is 300.000 m from the camera (the terrain cell test);
    // the object gate keeps it at 300 and drops it at 299.
    expect(cellInSceneGate(300, [0, 0, 0, 0, 0], CAMERA, 8, 8, DX, DY, 0)).toBe(true);
    expect(cellInSceneGate(299, [0, 0, 0, 0, 0], CAMERA, 8, 8, DX, DY, 0)).toBe(false);
    // A near cull keeps only the far corner of the grid.
    expect(cellInSceneGate(-400, [0, 0, 0, 0, 0], CAMERA, 15, 15, DX, DY, 0)).toBe(true);
    expect(cellInSceneGate(-400, [0, 0, 0, 0, 0], CAMERA, 8, 8, DX, DY, 0)).toBe(false);
    // The corner height moves with the vertical scale (the corner's z).
    const flat = cellRenderDistance(CAMERA, 8 * DX, 8 * DY, 0);
    const raised = cellRenderDistance(CAMERA, 8 * DX, 8 * DY, 100);
    expect(raised).not.toBeCloseTo(flat, 6);
    expect(cellInSceneGate(raised + 0.5, [0, 0, 0, 0, 0], CAMERA, 8, 8, DX, DY, 100)).toBe(true);
    expect(cellInSceneGate(raised - 0.5, [0, 0, 0, 0, 0], CAMERA, 8, 8, DX, DY, 100)).toBe(false);
  });

  it('builds one byte per placement cell from the grid corners', () => {
    const far = cellVisibilityMask(420, [0, 0, 0, 0, 0], CAMERA, GRID, DX, DY, 1);
    let count = 0;
    for (let row = 0; row <= GRID.height; row += 1) {
      for (let col = 0; col <= GRID.width; col += 1) {
        const expected = inRenderRange(420, cellDistance(col, row));
        expect(far.visible[row * far.cols + col]).toBe(expected ? 1 : 0);
        if (expected) count += 1;
      }
    }
    expect(count).toBeGreaterThan(0);
    // The box alone: exactly its cell count, even with the range off.
    const box = cellVisibilityMask(0, [1, 2, 3, 5, 7], CAMERA, GRID, DX, DY, 1);
    let inBox = 0;
    for (let row = 0; row <= GRID.height; row += 1) {
      for (let col = 0; col <= GRID.width; col += 1) {
        if (box.visible[row * box.cols + col] === 1) inBox += 1;
      }
    }
    expect(inBox).toBe((5 - 2) * (7 - 3));
  });
});

describe('the bounding box', () => {
  // The scene's box is [on, x0, y0, x1, y1] in cells; the corners are sorted.
  const BOX: CellBox = [1, 2, 3, 5, 6];

  it('keeps cells in [x0,x1) × [y0,y1), edges half-open', () => {
    const oneCell = (col: number, row: number) => chunkInRenderBox(BOX, col, row, col + 1, row + 1);
    expect(oneCell(2, 3)).toBe(true);
    expect(oneCell(4, 5)).toBe(true);
    // The low edges are inclusive: cell (2,3) spans 2..3, 3..4.
    expect(oneCell(1, 3)).toBe(false);
    expect(oneCell(2, 2)).toBe(false);
    // The high edges are exclusive: the cell that starts at x1/y1 is outside.
    expect(oneCell(5, 3)).toBe(false);
    expect(oneCell(2, 6)).toBe(false);
  });

  it('sorts the two map clicks, so either order is the same box', () => {
    const flipped: CellBox = [1, 5, 6, 2, 3];
    for (const [col, row] of [
      [1, 2],
      [4, 5],
      [5, 2],
      [1, 6],
    ] as const) {
      expect(chunkInRenderBox(flipped, col, row, col + 1, row + 1)).toBe(
        chunkInRenderBox(BOX, col, row, col + 1, row + 1),
      );
    }
  });

  it('keeps every chunk when the box is off, and a chunk straddling the edge', () => {
    expect(chunkInRenderBox([0, 0, 0, 0, 0], 0, 0, 64, 64)).toBe(true);
    // A chunk ending exactly at the box's low edge has no cell in the box.
    expect(chunkInRenderBox(BOX, 0, 0, 2, 64)).toBe(false);
    expect(chunkInRenderBox(BOX, 0, 0, 3, 64)).toBe(true);
  });
});

describe('the coarse terrain shaders carry the per-cell gate', () => {
  it('embeds the gate in both coarse fragment variants', () => {
    for (const source of [TERRAIN_COLOR_FRAGMENT, TERRAIN_FRAGMENT]) {
      expect(source).toContain(RENDER_RANGE_GLSL);
      expect(source).toContain('if (!cellKept(cell)) discard;');
      // The placeholder variant fetches the cell corner height itself.
      expect(source).toContain('uHeights');
    }
  });

  it('mirrors renderRange.ts: the corner distance and both window sides', () => {
    expect(RENDER_RANGE_GLSL).toContain('#if !MESH');
    // The Classic arm measures from the camera; the reflection arm from the
    // real camera (never the mirrored eye) behind WATER_REFLECTION.
    expect(RENDER_RANGE_GLSL).toContain('vec3 rangeCamera = uCameraPos.xyz;');
    expect(RENDER_RANGE_GLSL).toContain('distance(rangeCamera, corner)');
    expect(RENDER_RANGE_GLSL).toContain('uReflectCamera.w > 0.5 ? uReflectCamera.xyz');
    expect(RENDER_RANGE_GLSL).toContain('uRenderRange >= 1.0 && d > uRenderRange');
    expect(RENDER_RANGE_GLSL).toContain('uRenderRange <= -1.0 && d < -uRenderRange');
    // The corner is the cell's (col,row) lattice point at its scaled height.
    expect(RENDER_RANGE_GLSL).toContain('float(cell.x) * uGridParams.x');
    expect(RENDER_RANGE_GLSL).toContain('float(cell.y) * uGridParams.y');
    expect(RENDER_RANGE_GLSL).toContain('float(heightAt(cell)) * uTerrainLines.w');
    // The box is the same half-open cell interval as chunkInRenderBox.
    expect(RENDER_RANGE_GLSL).toContain('cell.x < uBBox.x || cell.x >= uBBox.z');
    expect(RENDER_RANGE_GLSL).toContain('cell.y < uBBox.y || cell.y >= uBBox.w');
  });
});
