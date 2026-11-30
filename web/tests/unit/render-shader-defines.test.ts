/**
 * The `#define` feature-flag convention (`render/gpu/program.ts`).
 *
 * Every shader variant is selected by a define that `compileProgram` emits into
 * the source header. The preview's terrain program once rendered nothing
 * because a **false** boolean was emitted as `#define MESH 0` while the shader
 * tested it with `#ifdef MESH`: the name is defined either way, so the adaptive
 * mesh branch compiled, `aGrid`/`uChunkOrigin` were optimised out (`aGrid`
 * became -1) and the coarse chunk mesh drew degenerate triangles.
 *
 * These tests pin both halves of the fix: a boolean is always emitted as `1`
 * or `0` (GLSL ES rejects an undefined identifier in `#if`, unlike C), and no
 * shader tests a flag with `#ifdef`/`#ifndef` (a name defined as `0` is still
 * defined) — the explicit `#if NAME` form is the convention.
 */
import { describe, expect, it } from 'vitest';

import { defineHeader } from '@/render/gpu/program';
import {
  CLOUD_FRAGMENT,
  CLOUD_VERTEX,
  STAR_FRAGMENT,
  STAR_VERTEX,
  ATMOSPHERE_FRAGMENT,
  ATMOSPHERE_VERTEX,
} from '@/render/shaders/atmosphere';
import { IMAGE_FRAGMENT, IMAGE_VERTEX } from '@/render/shaders/image';
import { HOUSE_FRAGMENT, HOUSE_VERTEX } from '@/render/shaders/houses';
import {
  HOUSE_SHADOW_VERTEX,
  SHADOW_DEPTH_FRAGMENT,
  SHADOW_SAMPLE_GLSL,
  TERRAIN_SHADOW_VERTEX,
  TREE_SHADOW_VERTEX,
} from '@/render/shaders/shadow';
import {
  SKY_FRAGMENT,
  SKY_VERTEX,
  TERRAIN_COLOR_FRAGMENT,
  TERRAIN_FRAGMENT,
  TERRAIN_VERTEX,
} from '@/render/shaders/terrain';
import { TREE_FRAGMENT, TREE_VERTEX } from '@/render/shaders/trees';

const SHADERS: Record<string, string> = {
  ATMOSPHERE_VERTEX,
  ATMOSPHERE_FRAGMENT,
  CLOUD_VERTEX,
  CLOUD_FRAGMENT,
  STAR_VERTEX,
  STAR_FRAGMENT,
  IMAGE_VERTEX,
  IMAGE_FRAGMENT,
  TERRAIN_VERTEX,
  TERRAIN_FRAGMENT,
  TERRAIN_COLOR_FRAGMENT,
  SKY_VERTEX,
  SKY_FRAGMENT,
  TREE_VERTEX,
  TREE_FRAGMENT,
  HOUSE_VERTEX,
  HOUSE_FRAGMENT,
  SHADOW_SAMPLE_GLSL,
  SHADOW_DEPTH_FRAGMENT,
  TERRAIN_SHADOW_VERTEX,
  TREE_SHADOW_VERTEX,
  HOUSE_SHADOW_VERTEX,
};

describe('defineHeader', () => {
  it('emits a true boolean as 1', () => {
    expect(defineHeader({ MESH: true })).toBe('#define MESH 1\n');
  });

  it('emits a false boolean as 0 (GLSL ES rejects an undefined name in #if)', () => {
    expect(defineHeader({ MESH: false })).toBe('#define MESH 0\n');
  });

  it('emits numbers and strings verbatim', () => {
    expect(defineHeader({ COUNT: 4, NAME: 'x' })).toBe('#define COUNT 4\n#define NAME x\n');
  });

  it('emits every flag, so none is left undefined', () => {
    expect(defineHeader({ CLASSIC: true, MESH: false })).toBe(
      '#define CLASSIC 1\n#define MESH 0\n',
    );
  });
});

describe('shader feature flags', () => {
  it('never uses #ifdef / #ifndef (every flag is a numeric define)', () => {
    const offenders = Object.entries(SHADERS).flatMap(([name, source]) =>
      source
        .split('\n')
        .map((line, index) => ({ line: line.trim(), index }))
        .filter(({ line }) => /^#\s*(ifdef|ifndef)\b/.test(line))
        .map(({ line, index }) => `${name}:${index + 1}: ${line}`),
    );
    expect(offenders).toEqual([]);
  });

  it('guards the adaptive-mesh branch with #if MESH / #if !MESH', () => {
    expect(TERRAIN_VERTEX).toContain('#if MESH');
    expect(TERRAIN_VERTEX).toContain('#if !MESH');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if MESH');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if !MESH');
  });
});
