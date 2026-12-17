/**
 * Which terrain edits run on the kernel's **generation lane**.
 *
 * The kernel runs synchronously inside its worker, so the only way to stop a
 * call is to terminate the worker it runs on (`client.ts`). Short edits
 * (Smooth, a brush stroke, …) stay on the main lane with every other call. An
 * edit that can take seconds on a large grid runs on the generation lane
 * instead, where `KernelClient.applyEdit(grid, seed, edit, { token,
 * onProgress })` reports progress and `cancelGeneration(token)` stops it
 * without touching main-lane calls.
 *
 * ## Adding a long-running edit kind
 *
 * 1. Rust: add the `Edit` variant and its `terrain::apply` arm (ticking a
 *    `Progress` built from the sink it is given), then a wasm export in
 *    `kernel/src/api.rs` that ends in `token: u32, progress:
 *    Option<js_sys::Function>` and wraps `terrain::apply` in `run_job` (see
 *    its doc comment).
 * 2. TypeScript: add the `TerrainEdit` variant (`scene/terrain.ts`) and its
 *    entry in `EDIT_KINDS` (`scene/document.ts`), and a case in
 *    `applyEditToWasm` (`kernel/worker.ts`) that passes `job.token` and
 *    `job.onProgress` to the export.
 * 3. List the kind in {@link GENERATION_LANE_EDIT_KINDS} below. Nothing else
 *    in the client changes: the routing, the retry after another token's
 *    cancel and the progress callback are shared with `generate`.
 */
import type { TerrainEdit } from '@/scene/terrain';

/** The edit kinds that run on the generation lane (cancellable, with progress). */
export const GENERATION_LANE_EDIT_KINDS: ReadonlySet<TerrainEdit['kind']> = new Set<
  TerrainEdit['kind']
>(['refine', 'thermalErosion', 'hydraulicErosion']);

/** True when `edit` runs on the generation lane rather than the main lane. */
export function runsOnGenerationLane(edit: TerrainEdit): boolean {
  return GENERATION_LANE_EDIT_KINDS.has(edit.kind);
}
