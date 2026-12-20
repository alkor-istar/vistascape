# Architecture

VistaScape is a client-only web application. React renders the shell and the
screen panels; a Rust compute kernel compiled to WebAssembly runs in a Web
Worker; WebGL2 draws the preview and the final image. There is no backend and
no network dependency at runtime.

## Source layout

```
web/
  src/
    app/        application shell: menus, layout, dialogs, session glue
    screens/    the 18 screen implementations, one folder per feature
    scene/      scene document, store, derived state, file codecs
    render/     WebGL2 renderer, preview loop, atmosphere, image output
    kernel/     worker + typed client for the WASM kernel
    io/         blob store, file access, autosave, image codecs
  kernel/       the Rust crate (formats, terrain, shading, water, trees, paths)
tools/formats/  standalone Python readers/writers and the format specifications
docs/           this documentation
```

## The scene document

`web/src/scene/document.ts` defines the scene document: plain JSON plus
content-addressed references to large binary data. It is the single source of
truth for the UI, the renderer and every exporter.

The document contains:

| Part                 | Contents                                                                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings`           | Every catalog row of kind _setting_: camera, light, sky, terrain, water, trees, texture, render and image options. Defaults come from `schema.gen.ts`.                                   |
| `colours`            | 256 material slots, each RGB plus the five attribute bytes (Phong intensity/sharpness, flare intensity/radius, roughness).                                                               |
| `terrain`            | The grid source (`generated` with parameters, or `imported` with a blob id) and an ordered, undoable edit log; `origin` records where an imported landscape was placed in a larger grid. |
| `objects`            | Placed houses and trees (a cell, a rotation and, for houses, an optional vertical offset in metres).                                                                                     |
| `roads`, `paints`    | Road, water, beach and cleared cells written into the colour map.                                                                                                                        |
| `trees`              | The four per-zone type lists. Zone masks and densities live in `settings`.                                                                                                               |
| `path`               | Animation path nodes and the raw path-settings words.                                                                                                                                    |
| `textures`           | The per-slot texture table: name, optional embedded blob, dimensions and Deformation.                                                                                                    |
| `images`             | Background and foreground overlay image references.                                                                                                                                      |
| `cloudPatternBlobId` | The 256 × 256 cloud density bitmap.                                                                                                                                                      |
| `importV4s`          | Opaque data needed to round-trip a legacy `.V4S` exactly.                                                                                                                                |

Derived values are never stored. `scene/derived.ts`, `scene/colorMaps.ts`,
`scene/terrainRuntime.ts` and the kernel recompute everything that follows from
the settings: colour and shade maps, tree and house instances, wave fields and
the working elevation grid.

The document is serialised as the native `.vscape` archive
([scene-format.md](scene-format.md)).

## Store and undo

`scene/store.ts` is a Zustand store with Immer. Every edit goes through an
action that updates the document and advances a per-area revision counter.
Undo and redo replay the store's history. Because revisions are explicit,
caches keyed on a revision can tell whether derived output is stale.

The areas are `settings`, `colours`, `terrain`, `objects`, `trees`, `path`,
`editor` and `animation`. `areaOfPatchPath` maps a patch's top-level key to an
area and falls back to `settings` for unknown keys. The optional editor fields
(`materials`, `views`, `looks`, `renderQueue`) count as `editor` and the
animation tracks as `animation`, so editing names, views or the queue never
invalidates a settings-keyed cache. These fields are never read by the legacy
writers; `tests/unit/legacy-drop.test.ts` checks that the `.V4S` bytes are the
same with and without them and that `.vscape` keeps them.

The Materials panel (`screens/materials/`) edits `colours` and `materials`
through `screens/colours/materialEdits.ts`: single-slot drags coalesce per slot
and attribute, multi-slot actions (paste, Spread, Gradient, swap) are one step
and skip locked slots, and relative OKLCH edits are computed from a snapshot
taken when the drag starts, so rounding to 8 bits never drifts. The panel's
selection, filters, clipboard and armed pick mode live in
`scene/materialUiState.ts`, not in the document. Slot roles
(`scene/materialRoles.ts`) and the shader-feature map
(`scene/materialFeatures.ts`) are computed tables; `render/activePreview.ts`
gives the panel the live preview for "pick slot" (`renderer.pickSlot`) and the
eyedropper (`captureFrame`).

Looks (`scene/lookPresets.ts`, `screens/looks/`) are bundled presets
(`lookPresets.json`) plus the user's, kept in IndexedDB (`io/lookStore.ts`) and
exchanged as `.vslook` JSON. A look is `{ id, label, settings, colours? }`:
settings are limited to `LOOK_SETTING_IDS` and slot writes skip
`document.materials.locked`. Applying one is a single `store.update`. A look
can be shown without committing it through the transient **look override**
(`render/lookOverride.ts`):

- `setLookOverride(look | null, owner)` installs or clears it; only the owner
  that installed it can clear it, and a different owner replaces it.
- `Preview.syncScene` draws `withLookOverride(document, look)` under the camera
  and sun-drag overrides, so a final render started through the render hook
  sees it too.
- The settings the kernel maps read (sun, shadows, contrast, tree and snow
  lines) also go through `setColorMapsOverride({ settings }, owner)`
  (`scene/colorMaps.ts`). Colour-map overrides are kept per owner and merged,
  so an animation run's forced `polygon_size` and a look preview coexist.
  Cloud and physical-sky assets follow the committed document only.
- `withLookInstalled(look, owner, task)` runs `task` with a look installed and
  always clears it. The keyframes (U8) pass a synthetic
  `{ id, label, settings }` per frame, and the render queue (U10) installs a
  job's look around `whenRenderInputsSettled()`.

Thumbnails (`app/lookThumbnails.ts`) are rendered one at a time while idle,
holding the final-render slot and the override for a whole batch, and cached by
look, scene revision and render mode. Compare (`app/compare.ts`,
`app/CompareView.tsx`) keeps snapshots as in-memory object URLs only.

Terrain edits are stored, not baked: the edit log is replayed over the source
grid (or the imported blob) to produce the working grid. This keeps imported
data untouched and makes undo cheap and exact.

Each log entry may carry layer metadata (`id`, `disabled`, `label`;
`TerrainEditMeta`). `activeEdits()` filters disabled entries and strips the
metadata, and every consumer of the log (cache keys, replay, grid spacing,
vertical scale, colour-map and `.V4S` gating, the persistent stretch position)
reads it through that function, so names and ids never change a key.
`scene/terrainLayers.ts` holds the pure layer rules: edits are classified as
barrier (change the grid size), addressed (coordinates or captured spacing tied
to one size) or global, and only global edits cross barriers.

## Blob store

`io/blobStore.ts` stores binary sections by the SHA-256 of their bytes. The app
uses an IndexedDB-backed store; tests and native-scene reads use an in-memory
one. The elevation grid, imported colour/shade maps, cloud pattern, overlays and
embedded textures live here, so the JSON stays small and identical blobs are
stored once.

A sweeper removes blobs that no live document references, with a grace period
and explicit pins for blobs written by an in-flight load. The `.vscape` writer
only includes blobs the document references, and the reader verifies every
blob's name against its hash.

## Compute kernel

`web/kernel/` is a Rust crate built with `wasm-bindgen` to
`web/src/kernel/pkg/`. The worker (`src/kernel/worker.ts`) owns the WASM
instance and exposes plain async functions through Comlink; `src/kernel/client.ts`
is the typed main-thread handle.

Kernel responsibilities:

- format codecs: legacy `.V4S`/`.SCM`/`.DEM`/`.CLD`/texture tables, row
  compression, and the height-data importers;
- fractal terrain generation and the grid operations (enlarge, shrink,
  smooth, erode, stretch, refine, lake, river, vertical scale, sea level);
- colour and shade map construction, wave fields, tree and house placement
  and instancing, path expansion;
- elevation, ground-colour and DXF export.

The API is pure functions over typed arrays, with explicit transfer. Large
grids are moved rather than copied where possible: a batched pass hands the
kernel a private copy whose buffer may be detached. Long calls accept a
cancellation token and report progress. The worker never touches the DOM, and
the kernel keeps no hidden module state.

The client runs two workers. The _generation lane_ carries the cancellable
jobs: fractal generation and the long-running terrain edit kinds listed in
`src/kernel/editLanes.ts` (`applyEdit(grid, seed, edit, { token, onProgress })`).
The kernel computes synchronously, so `cancelGeneration(token)` terminates the
generation worker; a job queued there under another token is re-issued on the
fresh worker, which is why generation-lane inputs are always cloned, never
moved. Every other call, including the short edit kinds, runs on the main
lane, which a cancel never touches. On the Rust side a long job runs inside
`run_job` (`kernel/src/api.rs`), which wires the progress callback and the
token check into the `ProgressSink` its loops tick.

The same crate compiles natively, so `cargo test` exercises the codecs and
algorithms without a browser.

### Refine (smooth subdivision)

`refine` (`kernel/src/terrain/refine.rs`, Enhanced UI only) is the first
generation-lane edit kind. Each ×2 level predicts the new samples with a
separable cubic Hermite at the cell midpoint and copies the old samples, so
every coarse height passes through unchanged. A knot's tangent is the
Catmull-Rom one, limited:

- where both secants have the same sign, the Fritsch–Butland harmonic mean
  `2·d₀·d₁ / (d₀ + d₁)` (C1, no overshoot);
- at a local extremum (a peak or a ridge), the one-sided tangents `s·d₀` and
  `s·d₁`, where `s` is the peak sharpness;
- where either secant is zero, a flat tangent.

The x-then-y and y-then-x tensor orders are averaged, so the result commutes
with transposition. Without detail, every fine sample lies within its coarse
cell's corner range, and a tilted plane is reproduced exactly.

Detail goes on the new samples only. Its amplitude is `detail · 2^(−l·(1 +
decay))` at level `l`. A SplitMix64 hash of `(seed, level, col, row)` drives
it, independent of the Classic LCG streams. Masks taken from the predicted
surface scale it: steep faces (`smoothstep(tan²30°, tan²55°, |∇h|²)`), convex
crests (a ridged `1 − 2|n|` shape) and concave cells (damped).

The kernel works in `f32` with a fixed evaluation order and only `+ − × ÷`
(`2^−x` is a fixed Taylor series). It quantises once, rounding half to even.
Native and wasm results are bit-identical: `refine.rs` and
`tests/unit/terrain-refine.test.ts` assert the same golden hash. The edit
captures the coarse spacing (`spacing`), divides the effective spacing by
`factor`, and clears an imported colour map like Enlarge does. The 1D pieces
(`knot_tangents`, `hermite`) are public, for a render-side surface that must
match.

The edit runs under the replay's token. Cancelling a Refine the user has just
made retracts it from the document (the store's `retract`: undone without a
redo entry), so a cancel leaves the scene unchanged.

### Erosion (thermal)

`thermalErosion` (`kernel/src/terrain/erosion.rs`, Enhanced UI only) is the
second generation-lane edit kind and the home of the erosion family
(hydraulic droplets share the module and the Manipulation group,
`screens/terrain/ErosionGroup.tsx`). Parameters: `iterations`,
`talusDeg`, `rate` and the captured cell `spacing`. It uses no seed and does
not change the grid size.

Each pass is a Jacobi relaxation over the 8-neighbourhood on an `f32` copy of
the sample lattice: a cell sheds `rate/2` of its largest excess over
`tan(talus)·distance` (cell spacing, times √2 on diagonals) to its lower
neighbours in proportion to their excess, through a separate delta buffer, so
the result does not depend on visit order and mass is conserved. The outer
ring of the lattice is pinned (transfers across it are skipped). Determinism
follows the Refine rules: only `+ − × ÷` and `sqrt`, a fixed summation order,
the talus tangent from a fixed Taylor series (no libm `tan`), and one
round-half-to-even quantisation at the end. `erosion.rs` and
`tests/unit/terrain-erosion.test.ts` assert the same golden hash. Progress
ticks once per 32 rows of every pass, so cancel latency stays in the
millisecond range even on a 4098² grid. Cancelling a just-made erosion
retracts it, as for Refine.

### Erosion (hydraulic) and the deposition map

`hydraulicErosion` (`kernel/src/terrain/erosion.rs`, wasm export
`hydraulic_erode`, Enhanced UI only, same Erosion group) is the third
generation-lane edit kind. Parameters: `droplets` (per working cell, up to 4),
`inertia`, `capacity`, `strength` (erosion rate), `deposition` (rate),
`evaporation`, `radius` (erosion brush, 1 to 8 cells) and the captured cell
`spacing`. It **reads the scene seed** (`editUsesSeed`), so the seed is part
of its cache key, and it does not change the grid size.

Droplets run one after another in index order on an `f32` copy of the
lattice. Each starts at an interior position hashed from `(seed, index)`
(SplitMix64; the Classic LCG streams are not touched, so Preview state cannot
leak in) and walks one cell per step for at most 48 steps: the bilinear
gradient turns its direction (`inertia`), the height drop of the move and its
speed and water give a carrying capacity, and it either erodes (through a
`radius − distance` weighted brush, never below its next height, so converging
droplets cannot dig runaway pits) or deposits (bilinearly on its cell's four
corners; uphill moves fill the pit behind). A droplet that leaves the interior
takes its sediment off the map; one that stops drops what it carries. The
material balance is therefore exact up to `f32` rounding (eroded = deposited +
removed at the border), which `erosion.rs` tests. The border ring is pinned,
as for thermal. Determinism: integer hashing for the randomness, only
`+ − × ÷` and `sqrt`, fixed order, one round-half-to-even quantisation at the
end. `erosion.rs` and `tests/unit/terrain-hydraulic.test.ts` assert the same
golden hashes of a 129² run (grid and deposition map).

Progress ticks once per 2048 droplets, so a cancel lands within about 10 ms.
Measured (release wasm, Node, one core): 2.9–4 µs per droplet at a 2–3 cell
brush, i.e. about 0.75 s for 1026² at the UI default (0.25 droplets per cell,
radius 2), about 3 s for 2050² and about 13–20 s for 4098²; 0.5 droplets per
cell with radius 3 is about 33–50 s at 4098². The UI suggests 0.25 droplets
per cell or fewer from Mega up. A 4098² run cancelled at 10 % stopped
9 ms after the cancel.

**The deposition map** is the edit's side output and is derived data: it is
never stored in the document. One `u8` per buffer sample (the grid's
`(h+2)·(w+2)` layout) holds the net height the cell gained, 1/32 m per unit
(saturating at 255 ≈ 8 m), 0 where the cell lost height and on the border.
The wasm result carries it (`TerrainGrid.take_deposition`), the worker returns
it with the edit's reply, and `KernelClient.applyEdit` hands it to
`options.onDeposition`. The replay (`scene/terrain.ts`) stores it in the
replay cache's `DepositionCache` (`scene/deposition.ts`: memory LRU plus its
own IndexedDB database) **under the state key of the log prefix that ends with
the edit** (`terrainStateHash`), next to the grid of the same key.

The map that describes a grid is the one of the **last** hydraulic edit in the
replayed log, unless a later edit resizes the grid (Enlarge, Shrink, Refine):
`depositionSourceIndex(edits)`. Later same-size edits (brushes, thermal, …)
keep it. `ReplayResult.deposition` returns it (checked against the grid's
dimensions), and the runtime publishes it as `TerrainRuntimeState.deposition`
/ `getTerrainDeposition()`. It is null when the log has no hydraulic edit,
after a resize, or when the map is no longer cached (for example after the
browser dropped the IndexedDB database): a consumer such as the terrain-analysis
`uTerrainAux` upload then uses its own fallback (curvature × flow). The map's
`key` is a stable identity for an upload: equal keys mean equal maps.

### Terrain analysis and `uTerrainAux`

The terrain analysis (`kernel/src/terrain/analysis.rs`, wasm export
`terrain_analysis`) turns the **final** derived grid (after the whole edit log
and the sea level) into per-sample flow, wetness, slope, curvature and
deposition. Like the deposition map it is derived data: it is never stored in
the document, and it is recomputed rather than replayed, so it stays correct
after later brush strokes or carves.

**Algorithms.** Elevations are `sample · vertical_scale` metres on the
`0..=w × 0..=h` lattice at the effective spacing.

- _Outlets_ are the border ring plus every sea sample (the sea level's water
  slots, `0x33..=0x37`); they receive flow and pass none on.
- A _priority flood_ (Barnes et al. 2014, with the FIFO queue for samples at
  or below the current level) visits every sample from the outlets in
  non-decreasing filled elevation, filling depressions to their spill level.
  Each sample remembers the neighbour that reached it.
- _MFD accumulation_ (Freeman, exponent 1) runs in reverse visit order: each
  sample passes its count (itself plus everything received) to its strictly
  lower neighbours on the filled surface, in proportion to drop / distance; a
  flat or filled sample passes it to the neighbour that reached it. Every cell
  therefore ends in exactly one outlet, and the outlets' total equals the
  sample count (tested on a plane, a cone, a V-valley and a pit).
- _Local terms_ come from a 3×3 finite-difference fit on the unfilled
  surface: slope `tan β`, and mean, profile and plan curvature in 1/m,
  positive on convex ground.
- _Wetness_ is `ln(a / max(tan β, 0.001))` with `a` the specific catchment
  area (accumulation × √(dx·dy), metres).
- _Deposition_ is the hydraulic erosion's map when one describes the grid
  (`TerrainRuntimeState.deposition`), otherwise the proxy
  `max(0, −κ_mean)/0.01 · log2(accumulation)/8` metres.

Only `+ − × ÷`, `sqrt`, rounding and a fixed series for the logarithm are
used, so native and wasm results are bit-identical; `analysis.rs` and
`tests/unit/terrain-analysis.test.ts` assert the same golden hash. Measured
natively (release, one core): about 0.4 s at 1025², 1.9 s at 2049²; about
8 s is expected at 4097².

**The layers.** The result is `AUX_LAYERS` (2) RGBA8 layers of
`(h+2)·(w+2)` texels in the grid's buffer layout, layer-major:

| layer.channel | content                               | decode (byte `b`)                    |
| ------------- | ------------------------------------- | ------------------------------------ |
| 0.R           | flow: specific catchment area `a` (m) | `a = 2^(b/8)`                        |
| 0.G           | wetness index                         | `b/8 − 2`                            |
| 0.B           | mean curvature (1/m)                  | signed, see below                    |
| 0.A           | terrain AO (horizon bake)             | `b/255`; 255 without the bake        |
| 1.R           | deposition (m)                        | `b/32` (the erosion map's own units) |
| 1.G           | water depth                           | 0, reserved for the water work       |
| 1.B           | slope `tan β`                         | `b / (255 − b)`                      |
| 1.A           | profile curvature (1/m)               | signed                               |

Signed curvature bytes are `128 + round(127·x/(1+|x|))` with `x = κ / 0.01`,
so `κ = 0.01 · y/(1−|y|)` with `y = (b − 128)/127`. Plan curvature is computed
(`analysis::local_terms`) but not packed. With the horizon bake (below) two
more layers follow: 2.RGBA and 3.RGBA are the horizon sines towards E, NE, N,
NW, W, SW, S, SE. Layers 4 and up are free for later per-sample data; a
producer that appends layers raises `TerrainAuxMaps.layers` and the upload
follows.

**Horizon bake and terrain AO** (`kernel/src/terrain/horizon.rs`, Enhanced
`terrainAo`). An optional pass of the same job (`terrain_analysis(…,
horizon = true)`, `analysis::terrain_aux_with`) generalises the Classic 1-bit
sun march of `shading.rs` (which Classic keeps):

- From every sample the kernel marches the eight lattice directions at steps
  of 1–6 cells, then two per octave (8, 12, 16, 24, …) to the grid edge; a
  step `s ≥ 8` reads a **max-height pyramid** level with blocks of at most
  `s/4` cells, which reports the block's highest sample _and its position_,
  so the elevation is measured to a real point and thin peaks between steps
  are not missed. The horizon is the largest tangent `(z − z₀)/distance`.
- AO: in each of the eight azimuth slices the cosine-weighted visibility above
  the local tangent plane is `cos²(h − t)` (1 when the horizon is below the
  tangent); the AO is their mean, so any plane is unoccluded and pits and
  valleys are darker. Stored as `round(255·ao)` in 0.A.
- The horizon is stored from the horizontal, `round(255·sin max(h, 0))`, so
  a sun at elevation `e` in direction `k` is behind terrain when
  `sin e < b/255` (the far-field soft shadow of the cascaded-shadow work).
- At most 1025² samples are marched: 2049² grids are marched at every 2nd
  sample and 4097² at every 4th, and the bytes are interpolated bilinearly
  back (AO is low frequency; the march still reads the full-resolution
  pyramid). Measured natively (release, loaded machine): about 1.4 s at
  1025², 1.6 s at 2049², 1.9 s at 4097² on top of the analysis.
- `f32` only with `+ − × ÷` and `sqrt` (no `atan`: angles are handled
  through their tangents and sines), fixed orders and tie-breaking: native
  and wasm agree, with a second golden hash (`GOLDEN_AUX_HORIZON`) asserted on
  both targets.

The bake is part of the cache key (`|hz`), and it runs only when a feature in
`HORIZON_CONSUMERS` (today `terrainAo` and `cascadedShadows`) is on; the plain two-layer analysis
is unchanged without it.

**Runtime and cache** (`scene/terrainAnalysis.ts`). The job runs on the
kernel's generation lane (`KernelClient.terrainAnalysis`) with its own
cancellation token range; a newer grid cancels a stale job, and a 200 ms quiet
period lets a burst of brush strokes settle first. The cache key is
`TerrainRuntimeState.stateKey` (the derive key: `terrainStateHash` plus the
raw sea level and the imported colour map) plus the vertical scale, the sea
level, the spacing and the deposition map's key. The last three results are
kept in memory; an undo back to an analysed state is a cache hit. The
analysis runs **on demand** only: the `terrainAux` flag must be on and
something must read it, either the preview's Analysis view or a consumer flag
listed in `TERRAIN_AUX_CONSUMERS`. Classic never computes it.

**Upload** (`render/terrainAux.ts`). One RGBA8 `TEXTURE_2D_ARRAY` tiled exactly
like the height texture (1024² tiles); analysis layer `l`, tile `(tx, ty)` is
array layer `l·tilesX·tilesY + ty·tilesX + tx`. It is bound on the fixed
texture unit 15, the terrain fragment's **16th and last** unit (0–13 are the
grid maps, textures, shadow and reflection; 14 is the sky atlas). Later
Enhanced features must add layers or use spare channels here rather than new
samplers (the volumetric clouds' shadow map shares the wave unit instead). The terrain fragment declares `uTerrainAux` and `uAuxView` only
under `TERRAIN_AUX`; `auxAt(cell, layer)` fetches a texel (NEAREST, integer
lookups, no filtering across tile seams). The renderer uploads a pushed set
lazily at the next terrain draw and only while it describes the grid on the
GPU. The **Analysis view** (Manipulation screen, Enhanced only) drapes one
channel in false colour over the lit preview in place of the ground colour;
a final render and the water-reflection pass ignore it, so with the view off
the output is unchanged.

### Terrain ambient: SH sky light and AO

The terrain fragment's ambient term (`render/shaders/ambient.ts`, two guarded
insertions after the Classic `ambient = m · uAmbient.rgb / 256`) has two
Enhanced flags, both on by default and both without a new sampler:

- **`shAmbient` (`SH_AMBIENT`)**: the ambient is `m · E(N) / 256` with `E`
  the sky's irradiance at the shading normal from nine L2 spherical-harmonic
  RGB coefficients (`uniform vec3 uShAmbient[9]`, set per terrain draw).
  `render/skyAmbient.ts` projects the sky on the CPU — Gauss–Legendre in
  `cos θ` per hemisphere × 32 azimuth steps, then the cosine-lobe factors
  `π, 2π/3, π/4` — whenever the sun, the atmosphere, the ambient or the sky
  colours change (memoised). The sky is the physical sky's CPU mirror
  (`skyMarchCpu` over the kernel's transmittance and multi-scattering tables)
  when the frame draws the physical sky, else the horizon → sky slot gradient
  decoded to linear; below the horizon a Lambertian ground of the
  `atmosphere` ground albedo, lit by the sky (and by the sun under the
  physical sky). The result is scaled per channel so the irradiance on an
  upward normal under a **reference** sky equals the Classic ambient
  coefficient: the same sky for the slot sky (flat open ground keeps the
  Classic ambient exactly), the same atmosphere with the sun at the zenith
  for the physical sky (so the ambient dims and tints at dusk, like
  `physicalSunCoefficient` does for the sun). Trees and houses keep the flat
  ambient.
- **`terrainAo` (`TERRAIN_AO`, needs `terrainAux`)**: the ambient term is
  multiplied by `uTerrainAux` 0.A, bilinear. `uAoOn` is 1 only while the
  bound layers carry the horizon bake, so a frame drawn before the job
  finishes (or after the grid changed) keeps the plain ambient.

### Enhanced material splatting

`materialSplat` (define `MATERIAL_SPLAT`, `render/materialSplat.ts`,
`render/shaders/materialSplat.ts`) replaces the terrain's one-slot pick with a
blend of up to four layers. It only applies where Classic re-picks a land
slot (the detail mesh's leaves, or a coarse cell whose colour-map slot is a
zone or cliff band); roads, water and beach keep the Classic path.

| layer    | slot                                                     | coverage                                                                   |
| -------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| zone     | the Classic non-snow band (coarse mesh: the cell's slot) | the rest                                                                   |
| cliff    | the Classic cliff or strata slot                         | `c`: slope around `floor(cliff angle) + 1`                                 |
| snow     | the Classic snow band                                    | `s`: elevation − valley term around the snow line, faded above a slope     |
| sediment | `material_rules` sediment slot (Bare 1)                  | `d`: concavity, wetness and deposition from `uTerrainAux`, faded on slopes |

Weights stack in Classic's precedence: `cliff = c`, `snow = (1−c)s`,
`sediment = (1−c)(1−s)d`, `zone = (1−c)(1−s)(1−d)`. They sum to 1, and
wherever every coverage is 0 or 1 the one remaining layer is exactly the
Classic slot (with zero blend widths and no sediment, everywhere). The low
tier keeps the two heaviest layers. **Height blending** then sharpens the
weights with each layer's relief height (`v = w + 0.5·H`, layers within
`heightBlend` of the top share the result); a zero weight stays zero. The
heaviest layer becomes the fragment's slot for the specular attributes and the
flare. Each layer's colour follows the Classic rules (Gouraud corner colour,
Blend average or slot colour, then the texel), and wet ground darkens by
`wetDarkening` × the wetness ramp. The CPU mirror is tested in
`tests/unit/material-splat.test.ts` and against the GPU in
`tests/e2e/material-splat.spec.ts`.

**Relief layers (normal maps).** Every textured slot gets a relief layer: an
RGBA8 image at the map's own size, RGB the tangent-space normal (`x` along u,
`y` along v, slope scale `width/64` per unit height) and A the height proxy
(`render/textureRelief.ts`). Bundled ground maps ship a grayscale **relief
map** at half resolution (`Ground/height/<name>.webp`, recorded in the
manifest's `relief` field; `scripts/optimize-textures.py --normals` derives it
from the full-resolution source art's luminance with a wrap-around blur and a
1 % contrast stretch). It is upsampled bilinearly and the normal is derived at
load; any other map derives the same proxy from its own pixels. Shipping the
height instead of a normal map keeps the bundle about 1.4 MB larger rather than
about 11 MB, and the normal is a pure function of the height.
`scene/textureRelief.ts` builds the layers on demand (only while the flag is
on) and the renderer adds them to the **same size-class arrays** as the maps,
after the map layers; the slot index's alpha then reads `2 + relief layer`
(every other reader only tests it against 0). No sampler is added: the
terrain fragment stays at 16 units. In the shader the relief is sampled with
the same triplanar projections and per-cell level as the albedo, and the
blended tangent normals are combined with the shading normal by a whiteout
blend per projection. The low tier keeps flat ground (|n.z| > 0.8) top-down
only.

**Inputs and settings.** The flag is listed in `TERRAIN_AUX_CONSUMERS`, so the
analysis runs while it is on; `uSplatParams.y` tells the shader whether the
layers describe the grid (without them the sediment layer is off). The rules
come from the port setting `material_rules` (13 numbers, docs/parameters.md),
packed into `uSplatRules[4]`. Final renders wait for the analysis and the
relief layers (`whenRenderInputsSettled`). With the flag off, and in Classic,
the shader source compiles exactly as before and the texture arrays are
uploaded without relief layers.

### Enhanced cascaded shadows

`cascadedShadows` (`CASCADED_SHADOWS`, rides on `shadowMaps`) replaces the
single camera-centred shadow map with 2–4 cascades (`render/shadow.ts`):

- **Layout per quality tier** (`cascadeLayout`, `tierValue`): low 2 × 1024,
  mid 3 × 2048, high 4 × 2048 in the preview; a final render draws 4096²
  cascades (2 × 2048 on the low tier), capped at `MAX_TEXTURE_SIZE`.
- **Splits**: practical splits (λ = 0.7) from 2 m to the RenderRange
  (3000 m without one, at most 8000 m). Each slice's bounding sphere (its
  radius depends only on the slice and the lens, so turning the camera keeps
  the texel size) gives a square region of the terrain box, its focus
  snapped to a texel-sized grid; `fitShadowCamera` then fits the stable,
  texel-snapped light camera. A sub-texel camera move leaves a cascade
  bit-identical or moves it by whole texels. The fit uses the shadow-map sun
  (`shadowSunDir`), so progressive passes jitter the cascades too.
- **One texture unit**: the cascades are the layers of one
  `DEPTH_COMPONENT24` `TEXTURE_2D_ARRAY` (`CascadedShadowMap`) on the single
  map's unit 12, sampled raw (`sampler2DArray`, `NEAREST`, no comparison) by
  the same `uShadowMap` uniform, so the terrain fragment's 16-unit budget is
  unchanged. New uniforms: `uCascadeViewProj[4]`, `uCascadeFit[4]` (half size,
  half depth, texel in metres, bias), `uCascadeParams` (count, penumbra
  tangent, taps, blend band).
- **Selection and blend** (`selectCascade` is the CPU mirror): the first
  cascade whose square holds the point; across the last 5% of its uv edge it
  blends into the next one, and the last cascade fades out
  (`shadowCoverage`).
- **PCSS**: 8 blocker-search taps, then 16 (preview) or 32 (final) filter
  taps on a Vogel disc turned per world position (stable across tiles). The
  penumbra is `gap · tan(0.27° · shadow_softness)` (`penumbraWidth`), 1–16
  texels. The single map's normal offset, receiver-plane slope and two-texel
  bias apply per cascade.
- **Casters**: every cascade draws the terrain and the houses; trees cast
  only into the first two. The whole array is cached like the single map.
- **Far field**: past the last cascade the terrain takes the horizon-map sun
  shadow (`HORIZON_SHADOW_GLSL`, `horizonSunVisibility` is the CPU mirror):
  the sun's elevation sine against the baked horizon sine towards its
  azimuth (the eight `uTerrainAux` layer 2–3 directions, interpolated), with a
  soft edge of the sun disc × softness (at least one 8-bit step).
  `uHorizonSun.w` is 0 until the horizon bake is bound; the far field then
  keeps the baked Classic self-shadow as before. Trees and houses beyond the
  cascades stay unshadowed.
- **Smooth surface**: under `smoothTerrain` the depth pass casts from the
  same bicubic surface as the lit terrain (`shaders/surface.ts`, shared by
  `TERRAIN_VERTEX` and `TERRAIN_SHADOW_VERTEX`), and the receiver is that
  surface at the fragment's position (`vShadowZ`, waves removed), for the
  single map and the cascades alike.

### Enhanced Poisson-disk trees

Classic tree placement takes one independent Bernoulli draw per eligible cell
with `p = density / 256`, so adjacent cells can clump. With the Enhanced
`POISSON_TREES` flag the kernel keeps the same eligibility rules (under-tree
slots, slope, zones, user trees and houses) and the same expected number of
trees, but visits candidates in a seeded hash order and keeps only those at
least an exclusion radius from every tree already kept:

```text
λ = p / (dx · dy)                         trees per m²
r(p) = 0.45 / √λ = 0.45 · √(dx · dy / p)  metres
```

At the default 30 m cells and density 50 (`p ≈ 0.195`) the radius is ≈ 30.5 m,
so orthogonal neighbours cannot both hold a tree. The target count is
`round(Σ pᵢ)` over the eligible cells, which preserves the classic density;
user trees also seed the spacing test so auto trees cannot be packed against
them. A spatial hash answers the neighbour query in constant time.

### Enhanced ecological trees

With `ecologicalTrees` (`ECOLOGICAL_TREES`, on top of `POISSON_TREES`) the
Poisson pass multiplies each forest cell's acceptance by a suitability
`s ∈ [0, 1]` (`kernel/src/trees/ecology.rs`):

```text
s = f_moisture · f_slope · f_aspect · f_altitude
f_moisture = 1 − w · (1 − smoothstep(4, 10, twi))      w: moisture weight
f_slope    = 1 − smoothstep(½·tan β_max, tan β_max, tan β)
f_aspect   = 1 − max(0, −b · northness)                b: aspect bias
f_altitude = 1 − 0.8 · smoothstep(0.7, 1, t)           t: height in the forest band
```

`twi` is the topographic wetness index of the terrain analysis (`uTerrainAux`
0.G, averaged over the cell's corners); slope, aspect and the forest band (the
height range of the under-tree cells) come from the grid. A candidate survives
a seeded per-cell thinning draw with probability `s`, keeps its zone's full
`p` in the target, and uses the radius of its own intensity `p·s` (floored at
`s = 1/16`), so the expected count is the density × the mean suitability and
sparse ground is also wider spaced. A suitability of exactly 1 everywhere is
byte-identical to the Poisson pass (Rust test); flag off is too. Only
`+ − × ÷`, `sqrt` and a fixed-series `tan` are used, so native and wasm agree.

The wetness is cut out of the published analysis (`scene/treeEcology.ts`, one
byte per buffer sample, passed to `tree_placement` as an extra array; never
stored). `ecologicalTrees` is listed in `TERRAIN_AUX_CONSUMERS`, the tree
layer's key includes the analysis key while the pass runs, and
`whenRenderInputsSettled` waits for the analysis before the colour maps, so a
still always uses it. Until the layers land the moisture term is 1. The
setting is `tree_ecology` `[moisture weight, max slope°, aspect bias]`.

## Renderer

`web/src/render/` is WebGL2. `renderer.ts` exposes a message-style API: the
owner pushes a scene (`setScene`) and asks for a frame (`render` for the
preview, `renderImage` for a final render). The renderer never reads the store.

A frame consists of:

- the sky dome, horizon plane, haze, stars, sun/moon discs and the cloud layer;
- the terrain mesh, built in chunks from the working grid, with the colour,
  shade and wave maps sampled as GPU textures;
- ground texture arrays selected by colour slot and mip level;
- 2D/3D trees and houses from the instance buffers the kernel produced;
- background/foreground image overlays and the atmosphere composite.

The preview loop (`preview.ts`) is render-on-demand: it redraws when the
document, camera or viewport changes, and it can lower resolution while the
camera moves. The final render draws at the image size into an offscreen
framebuffer and reads RGBA rows back for PNG encoding or video frames. The
preview is suspended during a final render or animation so the two paths do not
compete for the context or advance the wave phase twice.

The renderer and the kernel both work from the same derived state, so a pixel
the preview shows and a pixel the final render writes come from the same input.

### Device tier, idle loop and memory (mobile runtime)

**Tier.** `qualityTierOf` derives the capability tier from the context. The
pure `render/gpu/tier.ts` refines it with `deviceTier(capabilityTier, inputs)`:
the unmasked renderer family (Adreno, Mali-G, Xclipse, PowerVR, Apple),
`navigator.deviceMemory`, `hardwareConcurrency`, a coarse pointer, the preview's
warm-up frame time (coarse pointers only), the session step-down after context
losses and the Settings override (Auto, Low, Mid, High). It never exceeds the
capability tier and equals it on any fine-pointer machine (the renderer,
memory, core-count and warm-up rules apply to coarse pointers only; only the
override and the context-loss step-down apply everywhere). `tierRuntime.ts` gathers the browser inputs;
`GpuDevice.qualityTier` holds the result, so every existing `tierValue` user
follows it, and `Renderer.syncTier()` applies the texture and detail-mesh knobs
between draws. The knob table (DPR cap, dynamic-resolution ladder, single
shadow map, preview detail triangles, tree cap, texture-array edge,
anisotropy, final tile limit, maximum grid edge) lives in `tier.ts` as
getters. Its `high` column is the pre-tier constant set, so a desktop is
unchanged. `maxGridEdge(tier)` is exposed for the Creation screen.

**Context loss.** Loss and restore toast; `LossTracker` counts them, and two
within five minutes lower the tier once for the session (kept in
`sessionStorage`). A final render or export that returns nothing after a loss
says so (`renderFinal` toasts, the animation run reports "the graphics context
was lost during the export"); the slot, wake lock and preview suspension are
released in the same `finally` as before.

**Idle loop.** The preview stops its `requestAnimationFrame` loop when the
frame is clean and no detail build is pending, and the overlay shows `idle`.
Every input the preview draws from (store, grid, maps, assets, overrides,
feature settings, canvas resize, context restore, tier change) calls `wake`.
An owner's `stop()` (suspension, dispose) is not undone by a wake. Page
visibility is a suspension owner (`VISIBILITY_OWNER` in `previewSuspend.ts`):
hidden pages draw nothing and build no detail mesh. Final renders and exports
hold a Screen Wake Lock (`app/wakeLock.ts`) for as long as they hold the final
render slot.

**Memory.** A kernel lane is recycled (worker terminated, booted again on the
next call) once it is idle after a job over 2048² samples, or after 30 s idle
on the low tier (`kernel/client.ts`, `LaneRecyclePolicy`). Kernel results are
transferred; only inputs the main thread still reads are cloned. Undo entries
are Immer patches over the document, which holds blob ids, never grids. A long
job (a generation-lane call or a final render) flushes the autosave first
(`kernel/jobEvents.ts`). After a discard (`document.wasDiscarded`) or a page
that never reached `pagehide` (`app/sessionExit.ts`), the autosave is restored
silently with a toast instead of the prompt. Touch devices never show the
`beforeunload` prompt.

Enhanced features compile behind per-feature `#if` defines
(`render/features.ts`); Classic output never depends on them. The GPU device
(`render/gpu/device.ts`) derives a `qualityTier` (`low`, `mid` or `high`) from
the texture size limit, the fragment texture-unit count and the float
render-target and filtering extensions. Features pick their per-tier values
with `tierValue`; the tier caps quality only and never changes the scene
document. WebGL2 guarantees 16 fragment texture units, and
`tests/unit/render-sampler-budget.test.ts` checks every shader stage against
that limit for every combination of the defines that guard its samplers.

The Enhanced `smoothTerrain` flag (`SMOOTH_TERRAIN`) replaces the linear
sub-cell surface with a monotone bicubic (`render/terrainSurface.ts`). It
passes through every grid sample and limits its tangents (Fritsch–Butland on
monotone data, one-sided tangents scaled by the peak sharpness at an
extremum), so it never leaves its cell's corner range. The two tensor-product
orders are averaged, and the gradient is analytic. It uses Refine's
interpolant with one change: at an extremum the one-sided tangent is
`s · min(|d₀|, |d₁|)` with the sign of the cell's own secant, not `s·d`. Inside a
cell the second pass interpolates values that vary continuously, and `s·d`
would jump as a secant crosses zero. The two agree on monotone data and on
symmetric peaks. That module is the CPU
reference. The detail mesh puts each split vertex on the surface at its
jittered position, plus the mean of its parents' kicks plus its own kick,
which is damped on steep faces. The terrain vertex shader's `SURFACE_GLSL`
mirrors it for the chunk mesh. The surface is derived per frame from the grid
and `surface_smoothness`, and nothing is stored. Without the flag the mesh
bytes are unchanged (`tests/unit/render-detail-mesh-golden.test.ts`).

### Enhanced physical sky

With the `physicalSky` flag (`PHYSICAL_SKY`) and the scene's `sky_model` set to
1, one atmosphere model (Hillaire 2020) colours the sky dome, the aerial
perspective of every lit pass, the horizon plane and the sun light. The scene
document stores only the five `atmosphere` numbers; every table is derived.

- **Kernel** (`kernel/src/sky.rs`): the transmittance table (256 × 64,
  Bruneton's `(x_mu, x_r)` parametrisation) and the multi-scattering table
  (32 × 32, sun cosine × altitude), returned as RGBA binary16. The routines use
  only `+ - * /`, `sqrt` and a polynomial `exp`, so the native and wasm builds
  are bit-identical (golden hashes in both test suites). They are recomputed
  only when `atmosphere` changes (`scene/atmosphereAssets.ts`, cached by value).
- **GPU** (`render/sky.ts`, `render/shaders/sky.ts`): every table lives in one
  RGBA16F atlas on texture unit 14, so the terrain fragment stays within the
  16-unit budget (15 with the sky, 16 with `uTerrainAux` on unit 15). On
  `mid`/`high` devices that can render to
  half floats, a sky-view table (192 × 108 on `high`) and an aerial-perspective
  volume (32 × 32 directions × 32 distance slices on `high`, flattened into the
  atlas) are rendered from a separate source copy of the kernel tables when the
  sky's sun, the camera altitude or the atmosphere changes. The volume is
  parametrised by direction (the sky-view mapping) and distance rather than by
  screen froxels, so it is valid for any tile, supersampled frame or the water
  reflection pass. The `low` tier keeps only the kernel tables and marches 8
  steps per fragment.
- **Units**: kilometres over a 6360 km planet; the camera altitude is its world
  z in metres / 1000, and distances are taken camera-relative before the km
  conversion. Radiance is relative to a solar irradiance of 1 and is scaled by
  `SKY_RADIANCE_SCALE` into the renderer's pre-gain 0..255 domain, where the
  exposure gain applies as for any lit colour. Without a linear HDR resolve the
  sky is display-encoded (`pow(x, 1/2.2)`); `uSkyParams.y = 1` switches that
  off for a linear target.
- **Sun**: the sun coefficient is multiplied by the transmittance toward the
  sky's sun normalised to the zenith's, so a high sun keeps the slot colour and
  a low one reddens and dims. With `sun_from_time` on, the sky uses the true
  solar elevation (down to −20°) for twilight even though the stored
  declination is clamped at 0; a sun below the horizon draws no disc and gives
  no direct light.
- `render/skyModel.ts` is a CPU mirror of the GLSL (`tests/unit/sky-cpu.test.ts`).

### HDR pipeline

With the Enhanced `hdrPipeline` flag (`HDR_PIPELINE`), a frame is drawn in
linear light into an `RGBA16F` target and turned into display pixels by one
**resolve pass** (`render/post.ts`, `render/shaders/post.ts`):

- The lit passes (terrain, trees, houses) decode the slot colour or texel from
  sRGB, light it without the Classic integer quantisation, and write
  unclamped radiance (`render/shaders/outputEncoding.ts`). The haze colour is
  decoded on upload. The display-referred passes (sky dome, horizon, clouds,
  stars, sun and moon, the background image) decode their output colour.
  The physical sky is already linear: an HDR frame sets `uSkyParams.y = 1`,
  so its radiance is written as is, and the dome/horizon decode only their
  display-encoded vertex colours.
- The resolve applies, in order: the `exposure_ev` gain (2^EV, on top of the
  Classic exposure gain), the bloom (`BLOOM`), the `tone_curve` (0 knee,
  1 AgX, 2 ACES), the sRGB OETF, and a ±1-level triangular dither keyed on the
  pixel position. Alpha (the final render's background mask) passes through.
- The preview owns its float target and resolves onto the canvas; its
  foreground overlay is drawn after the resolve with a flag-off program, so it
  matches the final composite. The water reflection target is float too.
- A device without renderable half float drops the flag for the frame and
  tone-maps in the fragment shaders as before. With the flag off every program
  is the previous one; `tests/e2e/hdr.spec.ts` pins the flag-off frames' pixel
  hashes.

### Enhanced branch bending

`treeBending` (`TREE_BENDING`) makes the 3D `tree_bend` slider visible. The
classic split kinks only branches of 16 px or more at the templates' fixed
400 m distance, by `r·bend·|vec|/200000`, which is a few centimetres. With the
flag the threshold is 4 px and the divisor 40000 (`bend_split_r`), so more
branches split and the kink is five times larger. `TreeParams.enhanced_bend`
is part of `treeTemplateKey`; flag off is the classic split byte for byte.

### Enhanced tree wind and impostors

**Wind** (`treeWind`, `TREE_WIND`; `render/treeWind.ts`). The lit and the
shadow-depth tree vertex shaders displace each vertex downwind by
`A·r²·(0.7 + 0.3·sin(ωt + φ))` plus a small cross-wind flutter, with `r` the
height over the tree height, `φ` hashed from the tree's cell,
`A = min(0.004·speed·H·gust, 0.25·H)` and a gust term travelling along the
wind; the vertex drops by `|offset|²/2h` so stems bend instead of stretching.
Uniforms `uWind` (direction, speed, gust from the `wind` setting) and
`uWindTime`. Stills and the preview draw `t = 0` (deterministic); the
animation loop passes `windTime = point index / frame rate` through the render
hook (`RenderImageOptions.windTime`). The shadow cache key includes both.

**Impostors** (`treeImpostors`, `TREE_IMPOSTORS`; `render/treeImpostors.ts`,
`shaders/treeImpostors.ts`). In the preview, 3D trees under 16 px draw as
camera-facing quads instead of blade fans. The atlas is baked at runtime from
the kernel's 3D templates (depth 6 when present): per (species, 3D variant)
used by the layer, an `N × N` hemi-octahedral grid of orthographic views into
one layer of two RGBA8 texture arrays — material (colour slot, leaf flag,
coverage) and normal + depth. Tiers: 8×8 × 128 px (high, at most 8 atlases),
8×8 × 64 px (mid), 4×4 × 64 px (low); past the capacity each species bakes one
variant. The fragment blends the three nearest views with one-step
depth-aware parallax and then runs the mesh's own lit tree fragment
(`treeFragmentSource`), so colour slots, jitter, shade formulas, shadows, crown
self-shadow, haze and HDR match the mesh. The atlas lives in `GpuResources`, so
a context restore rebakes it; units 10 and 11 of the tree pass hold it (the
terrain fragment is untouched). Far trees still cast through their blade fans
in the shadow pass, and final renders never use impostors.

### Enhanced water

Two flags, `waterShading` (`WATER_SHADING`) and `fftWaves` (`FFT_WAVES`),
change how the terrain programs shade water slots (0x33–0x37). Water is part
of the terrain draw, whose fragment stage is at its texture-unit budget, so no
sampler is added: under either flag the renderer binds the **water surface
texture** (`render/waterShading.ts`) on the wave unit in place of the classic
`R32F` wave field. It is one `RG16F` 2D texture: the grid region at the origin
(R the classic wave height, G the water depth in metres) and the FFT ocean
tile's three RG planes (slopes; height and Jacobian; horizontal displacement),
each with a one-texel wrap border for seamless bilinear filtering, packed below
the grid (or beside it when that would exceed `MAX_TEXTURE_SIZE`). Classic and
flag-off frames keep the classic texture and read exactly what they did.

- **Depth** (`scene/waterDepth.ts`): the sea-level pass flattens the sea floor,
  so `applySeaLevel` keeps, beside the derived grid, one byte per sample of
  `(sea − raw height) · vertical scale` in 0.25 m steps (255 = not below the
  sea). The renderer writes it into G on water slots only (0 on land, 1000 m
  for water with no recorded depth such as a tool-made lake), so a shore corner
  pulls the interpolated depth to zero. Derived, never stored.
- **Ocean** (`kernel/src/ocean.rs`, `scene/oceanField.ts`): a seeded JONSWAP
  spectrum on a 256² tile of 256 m (wind speed and fetch from `wave_spectrum`,
  direction from `wave_source`), advanced with deep-water dispersion and
  transformed by four packed radix-2 inverse FFTs. The spectrum is Hermitian by
  construction (DC and Nyquist bins are zero), so every field is real. The
  kernel uses only `+ − × ÷`, `sqrt` and polynomial `exp`/`ln`/`sin`/`cos`, so
  the native and wasm tiles are bit-identical (golden hash in both suites). The
  tile's time is the wave phase at 25 frames per second; it is recomputed when
  the phase advances (every final animation frame) or a parameter changes, and
  the final render waits for it like the classic wave field.
- **Shading** (`render/shaders/water.ts`): the tile's slopes, at two scales
  (the second 2.7× larger and rotated, against repetition) and faded out when
  a pixel covers several texels, tilt the water normal; Beer–Lambert
  absorption with a per-channel extinction from the water slot colour and
  `water_clarity` blends the water colour toward the beach colour; shoreline
  foam is `(1 − smoothstep(0, 2 m, depth))` × a noise threshold × the crest
  factor from the Jacobian; Schlick's Fresnel (F0 0.02) mixes that body with
  the reflection — the planar reflection where it covers the fragment, else
  the sky (`skyRadiance()` under the physical sky, the horizon/sky slot blend
  otherwise) — and the sun's highlight is taken per fragment from the water
  normal. Under `HDR_PIPELINE` all of it is linear radiance. On the detail mesh
  with continuous LOD the vertices also move by the tile's height, faded to
  zero within 0.5–3 m of the shore and with distance (not on the `low` tier).
  The CPU mirrors (`waterSchlick`, `waterTransmittance`) are pinned to the GLSL
  by `tests/unit/water-shading.test.ts`; `tests/e2e/water.spec.ts` checks the
  programs on a real device.

### Volumetric clouds and cloud shadows

The `volumetricClouds` flag (`VOLUMETRIC_CLOUDS`) replaces the flat cloud
layer of `render/clouds.ts` on HDR frames whose scene has the clouds on and a
`cloud_thickness` above 0 (`render/volumetricClouds.ts`, `render/cloudPass.ts`,
`render/shaders/clouds3d.ts`). Without the HDR target, with the clouds' assets
not loaded yet or with thickness 0, the frame compiles the flag off and draws
the flat layer exactly as before.

- **Density.** A slab from `cloud_altitude` up by `cloud_thickness`. The
  coverage is the scene's 256² cloud pattern through the Classic cloud
  table's alpha (`cloud_coverage` / `cloud_sharpness`), bilinear on the
  Enhanced layer's mirrored world tiling and faded radially like it; a height
  profile whose top rises with the coverage; and a 64³ tileable Perlin–Worley
  `RGBA8` volume from the kernel (`kernel/src/cloud_noise.rs`, `cloud_noise`,
  bit-identical on both targets — golden hash in both suites), whose base
  channel is remapped from `[1 − coverage, 1]` and eroded by a 5× finer
  Worley channel. Extinction is `0.02 · cloud_density` per metre in a core.
  The noise is a derived asset (`scene/atmosphereAssets.ts`), loaded once
  when a scene has clouds with a thickness; never stored.
- **Lighting.** Per view step: the sun's optical depth through up to six cone
  samples, a dual-lobe Henyey–Greenstein phase (g 0.8 / −0.25), three
  multiple-scattering octaves (weight, depth and anisotropy halved per
  octave), a powder term, and a sky ambient rising with height. The light is
  the terrain's own (sun and ambient coefficients, so the physical sky's
  reddened sun applies), the albedo the cloud colour slot; the integrated
  cloud takes the frame's aerial perspective at its mean scattering depth.
- **Pass.** After the opaque scene and before the foreground and the resolve,
  the frame target's depth renderbuffer is blitted into a depth texture (no
  framebuffer feedback, the `RenderTarget` unchanged). A final render marches
  every pixel (128 steps) and blends `ONE, SRC_ALPHA` straight onto the
  `RGBA16F` target (premultiplied radiance, transmittance in alpha; the
  target's alpha and slot attachment are kept), so the float readback, bloom
  and export see the clouds. The preview marches a reduced `RGBA16F` buffer —
  ½ resolution with 32 / 24 steps on the high / mid tiers, ¼ resolution with
  16 steps and 3 cone samples on the low tier — and upsamples it with a
  depth-aware 4-tap filter. The steps are jittered per pixel (interleaved
  gradient noise, deterministic). `cloudSamplesPerPixel` is the cost model
  (density evaluations per output pixel: 4 on the low tier, ≈ 3.7 M per 720p
  frame), held to `CLOUD_PREVIEW_BUDGET` by `tests/unit/volumetric-clouds.test.ts`.
- **Cloud shadows.** The terrain fragment has no free texture unit, so the
  shadow map is a region of the **water surface texture** on the wave unit
  (below or beside the grid and ocean regions, R channel). The renderer binds
  that texture whenever the clouds are volumetric, even with both water flags
  off. Texel `q` on the cloud-base plane holds the sun transmittance of the
  column from `q` up through the slab (8 steps, computed on the CPU from the
  same density, 128² for the preview and 256² for a final render); a terrain
  point `p` reads `q = p.xy + s·(base − p.z)` with `s` the sun's horizontal
  slope (sun elevation clamped at sin = 0.1), so one map serves every height,
  and fades to no shadow as `p` rises through the slab. It dims the direct sun
  and its glint, never the ambient. The map depends on the clouds, the sun and
  the terrain bounds only (`CloudShadowCache`): moving the camera never
  recomputes it.
- **Tests.** The CPU mirror (`marchCloudRay`, `cloudDensity`, `cloudPhase`,
  `cloudSunScatter`, `cloudShadowAt`) is pinned by
  `tests/unit/volumetric-clouds.test.ts` (Classic thresholds, phase
  normalisation, Beer–Lambert against an independent quadrature, shadow map vs
  direct march, cost budget); `tests/e2e/clouds.spec.ts` checks the flag-off
  frames are unchanged, thickness 0 is the flat layer, determinism, tiling and
  the low tier's upsample on a real device.

### Bloom and the emissive flare

With `BLOOM` (on top of `hdrPipeline`) the resolve mixes in a bloom pyramid,
`mix(radiance, bloom, intensity)` in exposed linear light (`render/bloom.ts`,
`render/post.ts`, `render/shaders/post.ts`; setting `bloom` =
[intensity, threshold, radius]).

- **Base.** The frame is box-averaged by an integer factor `s ≥ 2` chosen so
  the base's larger side is about 960 pixels, whatever the frame size: the
  halo then has the same size relative to the picture in the preview and in a
  4096² final render. Blocks are aligned to the frame's bottom-left corner. The
  base is exposed, soft-thresholded (quadratic knee, threshold 0 = all light)
  and gets the **emissive flare**: every source pixel whose colour slot has a
  flare intensity adds `radiance × gain`, `gain = 4 · (I/100) · (r/10)` (capped
  at 16), while `flare` is on. Under the HDR pipeline this replaces the Classic
  8-bit flare pass; the slot attachment the old pass read is what identifies
  the glowing pixels, so no lit shader changed.
- **Pyramid.** `D_k` is the 13-tap downsample of `D_{k−1}` (Jimenez 2014) for
  4 / 5 / 6 levels on the low / mid / high tier; the upsample walks back with
  `U_k = mix(D_k, tent(U_{k+1}), a)`, `a = radius / (1 + radius)`. Every step
  is a weighted average, so threshold 0 keeps the picture's total light. The
  targets are `RGBA16F`, owned by `PostChain` and reused between frames.
- The preview prefilters on the GPU (`BLOOM_PREFILTER_FRAGMENT`, reading the
  float frame, its slot attachment and the slot attribute table); a final
  render builds the same base on the CPU (`BloomBaseBuilder`). The CPU mirror
  of every pass is pinned in `tests/unit/render-bloom.test.ts`.

### The float final path

An `hdrPipeline` final render (`render/floatFrame.ts`) never goes through
8 bits before the resolve:

1. Each tile renders into an `RGBA16F` target and is read back as halves
   (`RenderTarget.readHalfRows` / `beginReadHalfRows`; a device that only
   reads `FLOAT` gets exact half conversions).
2. `FloatFrameReducer` reduces each band (one row of tiles) with the scene's
   AA filter **in float**, so supersampling averages radiance, into an
   output-size half frame. Every half is decoded through a table that maps
   NaN and negatives to 0 and Inf to 65504, so the frame is always finite.
3. The same rows feed the bloom base (with the slot bytes for the emissive
   flare).
4. After the last tile the pyramid runs once on the whole frame's base, then
   the float frame is uploaded and resolved one output tile at a time into
   `RGBA8`. The scene's pixel dither runs on those display rows, then the
   foreground overlay.

**Seams.** Only the reduce and the bloom look across a tile border. The
reduce keeps the source rows a pending output row still needs, as the 8-bit
reducer does. The bloom is two-pass: tiles only accumulate the base, and the
pyramid runs after all of them, so a light's halo reaches its neighbours; the
resolve samples that one whole-frame bloom texture at the pixel's frame
position, so its output tiles need no overlap (`render-float-frame.test.ts`,
and the tiled-vs-one-pass check in `tests/e2e/hdr.spec.ts`).

**Memory.** `floatFrameMemory` is the budget's arithmetic, checked against the
reducer's own peak: the half frame (8 B per output pixel, 134 MB at 4096²),
one band of halves plus its slot bytes, one tile's readback, the bloom base
and the `RGBA8` result. At 4096² with 2× antialiasing and 800-pixel tiles it is
about 300 MB, under the 384 MiB budget (also with 4× supersampling). The GPU
side adds only the tile targets and a sub-1000-pixel pyramid.

**Float frame API.** `renderImage(Async)(…, { keepFloat: true })` returns
`RenderedImage.float`: `{ width, height, rgba: Uint16Array, exposure, curve }`,
top-down RGBA half bits of the linear, scene-referred frame as lit (the
Classic exposure gain applied), **before** the EV exposure, the bloom and the
tone curve; alpha is the coverage mask. The exposure scale and curve id say
how the 8-bit result displayed it. Without `keepFloat` the buffer is released
once the frame is resolved. With `keepFloat` and bloom on, `float.bloom`
also carries the CPU bloom pyramid's top level (`bloomPyramid`, the mirror of
the GPU pyramid), its mix fraction and its position scale.

**HDR export (R3c).** `RenderHookOptions.keepFloat` / `renderFinal({ keepFloat })`
carry the float frame to `RenderedFrame.float`; only the Render button asks, so
scripts and animations never hold the 8 B per pixel buffer. `io/hdrEncode.ts`
holds the writers, with no dependency beyond `fflate`'s zlib:

- `encodePng16`: 16-bit RGB, `Sub` filtered, `sRGB` and `gAMA` chunks, CRC-32
  and Adler-32 checked in `hdr-encode.test.ts`. Its rows come from
  `render/displayFrame.ts` (`displayRow16`), the CPU mirror of the resolve
  (EV, bloom mix, tone curve, sRGB OETF). The CPU path leaves out the pixel
  dither and the foreground overlay. It yields to the event loop while it runs.
- `encodeExrHalf`: single-part scanline OpenEXR, `NO_COMPRESSION`, `HALF`
  channels A, B, G, R, increasing-Y, NaN to 0 and Inf to 65504, alpha 1, plus
  the custom attributes `vistascapeExposure` and `vistascapeToneCurve`.

Image ▸ Save lists both; `MenuBar`'s `disabledActions` greys them with a
tooltip when the displayed picture has no float frame.

### Progressive final render

With `progressiveRender` (`PROGRESSIVE_RENDER`, on top of the float final
path) and `progressive_samples` above 1, every tile is drawn that many times
and the passes are averaged in linear light before the float reduce
(`render/progressive.ts`). One pass, the default, is the ordinary render: the
flag adds no shader code, and pass 0 uses the unjittered scene.

Each pass `i > 0` draws a copy of the scene snapshot with:

- **AA jitter:** the camera matrix offset by a sub-pixel amount of the drawn
  (supersampled) frame, from the Halton (2, 3) sequence. The passes integrate
  each source pixel's footprint on top of the supersampling reduce.
- **Depth of field:** a thin lens, `dof` = [aperture diameter, focus
  distance] in metres. The eye moves to a point of the aperture disc
  (Halton (5, 7) through the Shirley–Chiu concentric map) along the camera's
  right/up axes, and the projection is sheared so the focus plane stays put:
  `x' = F·(vx − lx) + (F·lx/f + 2·jx/M)·w`. Aperture 0 leaves the matrix
  untouched. Only the matrix moves: shading keeps the real camera position.
- **Soft shadows:** the shadow map's sun direction (`SceneSnapshot.shadowSunDir`)
  moves over the solar disc (radius 0.2665°, Halton (11, 13)), so the average
  gives shadow edges the real sun's penumbra. The lighting and the sun disc
  keep the true direction. The moved light refits the shadow map each pass.

Every sequence is rotated by half a period (Cranley–Patterson), so index 0 is
the centre of the pixel, lens and sun. The jittered matrix also gives the
pass its culling planes, so a tile's detail mesh is rebuilt for each pass's
frustum and no leaf the pass can see is culled. This is correct but costs a
rebuild per pass; a padded union frustum would let the passes share one mesh.

**Accumulation.** Each pass is read back as halves (the same polled readback
as the plain path) and added to a per-tile `Float32Array`
(`SampleAccumulator`, 16 B per tile pixel, about 10 MB for an 800² tile, on
top of the float budget). The mean goes to `FloatFrameReducer.addTile` as the
tile's halves, so the reduce, the bloom base, the resolve, the
`FloatFrame` given to `keepFloat` and `displayRow16` are unchanged. The
emissive-flare slot bytes come from pass 0. A sum of up to 2^13 halves of one
value is exact in float32, so N passes of a constant give the constant back
bit for bit. The mean is defined after any number of passes, and the decode
table maps NaN, Inf and negatives to safe radiance, so the partial mean is
always a complete, finite image. The plan's GPU accumulation target
(`RGBA32F` with `EXT_color_buffer_float`) is not used: the CPU sum is the
always-available path, and a pass's readback is small next to its draw.

**Limits.** The quality tier caps the passes: 16 on low, 64 on mid and 256 on
high. The async path checks the cancel flag between passes and yields to the
event loop, so Esc lands within one pass. A cancelled render returns
`cancelled` like any other final render. The preview never jitters. Classic,
the flag off and devices without half-float targets ignore both settings.
Tests: `tests/unit/render-progressive.test.ts` (sequences, matrices, sun
disc, accumulation) and `tests/e2e/progressive.spec.ts` (byte-identity with
one pass, determinism, aperture 0, tile seams).

### WebGPU outlook (research note)

This is a design note only. WebGL2 stays the baseline, and there is no WebGPU
code.

**Backend seams.** Most of the renderer calls `gl` directly. Before any port,
a thin backend boundary would go around what `render/gpu/` already
centralises:

- **Programs.** `ProgramCache` and `defineHeader` would become a pipeline
  cache keyed by (shader, defines, target formats). The GLSL would need a WGSL
  twin or a translation step. The `#if NAME` feature defines map onto WGSL
  `override` constants or generated variants.
- **Uniforms.** `UniformBlock` and the std140 `PerFrame` layout already match
  a WebGPU uniform buffer. The loose per-draw `gl.uniform*` calls in
  `renderer.ts`, `trees.ts`, `houses.ts` and `post.ts` would move into small
  per-pass blocks.
- **Targets and readback.** `RenderTarget`, `PixelRead<T>` and
  `beginReadHalfRows` already describe asynchronous readback. That maps
  directly onto `copyTextureToBuffer` + `mapAsync`.
- **Textures and units.** Texture arrays and the fixed sampler units
  (`SKY_ATLAS_UNIT`, the shadow and reflection units) would become bind-group
  layouts. The 16-unit budget becomes a bind-group budget.
- **Above the boundary.** The pass order in `drawFrame` and the CPU mirrors
  (`floatFrame.ts`, `bloom.ts`, `progressive.ts`, `skyModel.ts`,
  `displayFrame.ts`) do not touch the API and stay as they are.

**What would move to compute.**

1. The bloom pyramid and the final-render bloom base (now built on the CPU
   by `BloomBaseBuilder`).
2. The float reduce and the progressive accumulation. Summing passes in a
   storage buffer removes the per-pass readback.
3. The GPU-side sky tables (sky-view and aerial-perspective LUTs) and the FFT
   ocean spectrum.
4. Volumetric clouds, once they exist.
5. Later, path tracing on the heightfield as a max-mip ray march (no BVH),
   using the progressive accumulator as its integrator.

Terrain generation and erosion stay in the Rust kernel. Their golden hashes
need bit-identical native and wasm results, which GPU floating point cannot
promise.

**Fallback strategy.** WebGPU would be an optional backend, picked at
startup:

- `navigator.gpu` is present, `requestAdapter()` succeeds, and the adapter
  has the features the tier needs (`float32-filterable`; `shader-f16` is
  optional). Then WebGPU runs.
- Anything else runs WebGL2.
- A lost WebGPU device falls back to WebGL2 for the rest of the session.

Both backends read the same scene snapshot and pass the same pixel-hash
tests. The WebGPU path counts as an Enhanced feature flag, so Classic output
never depends on it. Static hosting is unaffected: WebGPU needs neither
`SharedArrayBuffer` nor COOP/COEP.

### Touch gestures

`app/gestures.ts` is a pure recogniser: components feed it `pointerdown/move/
up/cancel` and it reports tap, double-tap, long-press, one-finger drag and
two-finger pinch/pan (scale ratio, midpoint, midpoint movement). It tracks
touch pointers by `pointerId`; mouse and pen return `false` so the component
keeps its own path. Timers are injectable. The 3D viewport, the topo map and
the image window each create one recogniser and install their handlers from an
effect. A second finger ends the one-finger action (`onDragEnd` with reason
`second-finger`) before the pinch starts. Pinch dolly is
`pinchNotches(ratio) = log2(ratio) * 5`. The image window also zooms between
fit and 1:1+ (up to 4x) and toggles fit/1:1 on a double-tap.

## Bundled 3D models

Static glTF models live in `Objects/*.glb` (source) and are published by
`node web/scripts/sync-objects.mjs` to `web/public/objects/` plus
`web/src/scene/modelManifest.json`. A placed model is a `document.objects`
entry with `type: 'model:<id>'`, so selection, Move, rotation, vertical offset,
Delete and undo are the house paths; an optional `scale` multiplies the model's
normalised size (largest extent 20 m). Models have no colour-map code: the
`.V4S` writer skips them and the kernel never sees them.

`scene/models.ts` fetches and decodes a model only when a scene first places it
(`getModel`; `modelsVersion` wakes the preview), and the final render awaits
`preloadModels`. `render/models.ts` draws the base-colour texture with the
sun's Lambert term, the shadow map and the same haze/gain/output encoding as
houses, and the models also cast into the shadow map. The `.glb` files are not
in the service-worker precache, so a model needs a network fetch the first time
(then the HTTP cache). Skins, animations, Draco and external buffers are not
supported.

## Data flow

```
 user edit
    │
    ▼
 scene store ──────────────► derived state (colour/shade maps, instances)
    │                              │
    │                              ├──► WebGL2 renderer ──► preview / final PNG
    │                              │
    └──► kernel worker (WASM) ─────┘
             │
             └──► codecs and exporters
```

1. A screen action updates the document in the store.
2. The revision counters move. Selectors recompute the derived inputs that
   depend on the changed area.
3. Grid-scale work is sent to the worker; results come back as transferred
   typed arrays.
4. The renderer receives the new scene and draws on demand.
5. Exporters read the document (and the live phase where a render would have
   advanced it) and write the target format.

## Layout mode, density and the touch kit

`app/useLayoutMode.ts` picks one of `desktop`, `narrow`, `tablet` or `phone`
from three media queries (`(pointer: coarse)`, width >= 900 px, shortest side

> = 600 px) and a Settings override stored in localStorage
> (`app/layoutOverride.ts`). `layoutModeFor(inputs, override)` is the pure rule.
> `densityForMode` maps tablet and phone to `touch`, the others to `compact`.

`theme.density` (`'compact' | 'touch'`) is part of `VistaTheme`; compact is the
default and renders as before. `DensityProvider` / `withDensity` (`app/ui/density.tsx`)
re-provide a theme with another density. Every `@/app/ui` wrapper reads it: at
touch density inputs, selects and sliders are at least 48 px, push buttons at
least 24 px (`TOUCH_BUTTON_PX`), labels are 14 px, inputs 16 px and
rows are 8 px apart. `LayoutModeContext` (`app/ui/layoutModeContext.ts`) tells
wrappers the mode; `Dialog` is a full-screen sheet when it is `phone`.

New touch components in `app/ui`: `Sheet` (peek/half/full, drag handle, snap
maths in `sheetSnap.ts`), `SideSheet` (320-420 px), `TouchToolbar`, `Joystick`
(picture; axes maths in `joystickMath.ts`, same shape as `axesFromKeys`) and `MenuSheet`
(a `MenuItem[]` tree with accordion submenus). `Tooltip` shows on a 500 ms long
press for touch and pen pointers. The dev gallery (`/#/gallery`) shows both
densities and every component.

### The touch shell

`App` wraps everything as `ThemeProvider` > `DensityProvider
density={densityForMode(mode)}` > `LayoutModeContext.Provider value={mode}`
with `mode = useLayoutMode()`. Desktop and narrow render the existing shell
(the three-column grid, the narrow-layout drawers). For `tablet` and `phone`
`App` renders `app/layout/TouchShell.tsx` instead:

- `MenuBar` is a single 48 dp row (`touch` prop) holding `QuickToolbar`, which
  reads the mode: a phone (and a tablet under 900 px) shows New, Open, Save, Undo, Redo, Render, Search and a `⋯` `ToolbarMenu`
  whose items come from `overflowToolbarItems()` in `commands.ts`. Render is in the bar
  in every mode (icon only, labelled on a wide tablet).
- `ToolbarMenu` opens a `MenuSheet` in touch modes and the fixed dropdown
  otherwise. Outside-close listens for `pointerdown`; submenu parents in
  `MenuItems` open on click as well as on hover.
- `VerticalShell` is the layout of `PhoneShell` and of a portrait `TabletShell`:
  the menu bar, then a stage holding `CentreView` (flex 2), a `screens-pane`
  (flex 3) with the same memoized `RightColumn` as the desktop, and the floating
  panels. There is no curated phone copy, bottom sheet or bottom navigation.
  The stage switches to a row (view left, screens right, about 360 px) with CSS
  only, `@media (orientation: landscape) and (min-width: 600px)`, so the React
  tree never changes and section state and focus survive a rotation; the
  `min-width` keeps a portrait phone from flipping when the keyboard shrinks the
  window. A landscape `TabletShell` uses the `TouchToolbar` rail and a resizable
  `SideSheet` around the same `RightColumn`. The status bar is hidden on phones
  and portrait tablets; messages appear as toasts.
- `CentreView` shows either the 3D viewport or the topo map, never both (the
  swap button). The 3D viewport is still mounted once by `ViewportHost`;
  `ViewportSlot` re-parents it, so a swap or a layout change never remounts it.
  `Sheet` and its snap points remain for `MenuSheet` and the gallery.
- The `Joystick` is only a picture. `Viewport`'s touch gestures show it
  (`TouchStick`, state in `layout/touchStick.ts`) under a single finger and hide
  it on release or when a second finger lands (two fingers pan and dolly). In the
  Fly tool the stick writes `layout/touchFlight.ts`; `Viewport`'s flight loop adds
  those axes to `axesFromKeys(keys)` (`combineAxes`) and calls the same
  `flyPatch` with the `viewport-fly` coalesce key. In the Orbit tool the stick's
  deflection is an orbit rate (`viewport-orbit`).
- `app/backStack.ts` keeps one `history.pushState` entry (same URL, so
  `useHashRoute` sees nothing) per open overlay. `popstate` closes the
  topmost one through the owner's own close handler, the one its Escape rule
  runs. `Dialog`, `Sheet` (dismissible) and `FloatingPanel` register in touch
  modes only; `App` registers an armed map tool and the Image window. An owner
  that closes by itself releases its entry (`history.go(-1)`, whose `popstate`
  is ignored).
- `ShortcutDefinition.touch` (`{ icon, surface }`) records which touch control
  replaces a key; Help > Keyboard Shortcuts ignores it.
- Explicit variants of modifier gestures: the `image-save-targa-rle` action
  (same path as Shift+Save Targa) and the Gaussian antialiasing switch. Panels
  that lost their Window-menu entries are palette commands (`window-materials`,
  `window-looks`, `window-render-queue`) and the `panelsToolbarItems` menu.

## PWA packaging

The static build is an installable PWA (`vite-plugin-pwa`, `injectManifest`,
worker source `web/src/sw.ts`, app glue in `web/src/pwa/`). Every URL is
relative so a sub-path deployment works; `registerPwa()` (called from
`main.tsx`) does nothing in `npm run dev` and the unit tests.

- **Manifest:** `src/pwa/manifest.ts` (standalone, `display_override`, no
  `orientation`, icons from `scripts/pwa-icons.mjs`, screenshots from
  `scripts/pwa-screenshots.mjs`, `share_target`, `file_handlers`). Chrome
  colours match `app/theme.ts` and the `theme-color` meta tags; a unit test
  keeps them in step.
- **Precache (shell):** HTML, JS, worker, WASM, fonts, icons, guide, the
  startup scene and the textures it names (`src/pwa/startupTextures.ts` reads
  `public/scenes/startup.vscape` against `textureManifest.json` at build time).
  `maximumFileSizeToCacheInBytes` is 4 MiB because the kernel exceeds
  Workbox's 2 MiB default; `scripts/check-precache.ts` (run by `npm run build`)
  fails the build if the WASM or the shell is missing from `sw.js`.
- **Textures:** every other `textures/**` is CacheFirst in a cache named
  `vistascape-textures-<hash of textureManifest.json>`; the worker's activate
  step drops caches of older manifests. Settings can download the whole pack
  (`pwa/offlinePack.ts`, `pwa/offlineJob.ts`).
- **Updates:** `registerType: 'prompt'`. A waiting worker raises a sticky toast
  with a Reload action; applying it flushes autosave (`flushAutosave()` in
  `io/autosave.ts`), refuses while a final render or animation run is busy
  (`pwa/updateFlow.ts`), then sends `SKIP_WAITING` and reloads on `controlling`.
- **Storage:** `navigator.storage.persist()` on `appinstalled` and after the
  first explicit save; Settings shows `storage.estimate()`.
- **Share target:** `POST ./share-target` stores the first file in IndexedDB
  database `vistascape-share`, object store `shared` (key `id`; fields `name`,
  `type`, `size`, `createdAt`, `file`: Blob) and redirects to `./?shared=<id>`
  (`?shared-error=empty|invalid|storage` on failure). Records older than 24 h
  are pruned on the next share. `createIdbSharedFileStore()` reads/deletes them
  page-side.
- **Opening shared and launched files** (`app/sharedOpen.ts`, started from
  `SceneSession`): on startup `?shared=<id>` is taken once (memoised, so a
  double mount cannot lose it), the query is removed with `history.replaceState`,
  the record is read and deleted, and the file goes to
  `SceneFileApi.openSharedFile`, the same path as File ▸ Open. A restorable
  autosave is restored first (silently, so the restore prompt never hides the
  shared file), and the open then asks the usual unsaved-changes question if
  that session is dirty. Scenes (`.v4s .scm .dem .vscape`) open as landscapes,
  `.scr` runs, `.png`/`.tif(f)` go through the height import with its summary.
  Other image types and `.cld` are refused with a toast. `?shared-error=` shows
  a toast. `launchQueue` (feature-detected) feeds the same function once the
  startup decision is made.
- **Tests:** `tests/unit/android-files.test.ts`, `tests/e2e/shared-open.spec.ts`
  (seeds the IndexedDB record, opens `./?shared=<id>`), and
  `tests/e2e/offline.spec.ts`. The offline test
  builds the app into a scratch directory, serves it with `vite preview` (e2e
  port + 100), goes offline and reloads.
- **Play Store wrapper:** a Trusted Web Activity configured from this manifest
  (`web/scripts/twa-config.mjs`, templates in `android/`); see
  `docs/android-release.md`. `/.well-known/` is excluded from the navigation
  fallback and the precache so `assetlinks.json` always comes from the network.

### File output without a save picker (OPFS)

Android Chrome has no `showSaveFilePicker` or `showDirectoryPicker`. The
streaming outputs therefore go to the Origin Private File System:

- `io/opfsSink.ts` implements `AnimationSink` over an OPFS file
  (`vistascape-exports/<epoch ms>-<name>`), writing positionally through
  `createWritable` (the muxers seek back to patch headers). After the run,
  `getFile()` returns a disk-backed `File`; nothing is read into memory.
  A worker `createSyncAccessHandle` is not used: `createWritable` is enough on
  Chromium. Without OPFS writing the old in-memory path remains.
- `app/animationRun.ts` uses it when `showSaveFilePicker` is absent. The script
  `-o` ZIP and the render queue ZIP use `app/frameOutput.ts`
  (`createZipFrameOutput` with an OPFS sink) when there is no directory picker.
- `app/exportHandoff.ts` hands the finished file over from a sticky toast whose
  button is the user activation `navigator.share` needs: Share where
  `navigator.canShare({ files })` allows it, otherwise (or after a dismissed
  sheet or a failed share) Save, a blob-URL download of the disk-backed file.
  The OPFS file is deleted after a successful share; after a download it is
  deleted ten minutes later. `sweepStaleOpfsExports()` removes anything older
  than six hours at startup.
- `io/share.ts` holds `canShareFile`, `canShareImages` and `shareFile`. The
  Image window shows a Share button (and the render-finished toast a Share
  action) only when image files can be shared.
- Open pickers (`io/fileAccess.ts`): with a coarse pointer the fallback
  `<input type=file>` drops the extension-only `accept` (Android greys out
  unknown extensions) and the picked name is validated afterwards with an error
  toast. Desktop keeps the extension filter.
- `animationFormatSupport(size?)` probes the real export size and frame rate
  (the Animation screen's list still probes 1280x720@30); the H.264 config asks
  for `hardwareAcceleration: 'prefer-hardware'`; touch devices default to MP4.

## Testing

- `npm run typecheck`, ESLint and Prettier cover the TypeScript.
- Vitest unit tests cover the store, codecs, derivations and screens.
- `cargo test` covers the kernel natively, including integration tests for the
  codecs, terrain generation and hostile input.
- The Playwright smoke suite drives the shell, the test bridge and a full
  render in headless Chromium with SwiftShader. It uses the app's default
  scene, so it needs no reference images or external data.

### Testing on Android

Playwright has three projects: `chromium` (desktop; skips `@touch` specs),
`mobile-phone` (`devices['Pixel 7']`) and `mobile-tablet`
(`devices['Galaxy Tab S4 landscape']`). The mobile projects run only specs whose
title contains `@touch`. All use SwiftShader. Multi-touch (pinch, two-finger
pan, tap, long press) comes from `web/tests/e2e/touch.ts`, which sends CDP
`Input.dispatchTouchEvent`; `expectMinTargetSize(locator, 48)` asserts a touch
target size.

Real devices (not covered by CI):

1. Enable USB debugging, then `adb reverse tcp:5173 tcp:5173` so `localhost`
   is a secure context (service worker, OPFS) on the device. Run `npm run dev`
   and open `http://localhost:5173/` in Chrome on the device.
2. Debug from the desktop with `chrome://inspect` (DevTools, memory snapshots,
   performance traces). Check the GPU on the device at `chrome://gpu`.

Minimum device matrix:

| Class      | GPU / RAM                          | Device |
| ---------- | ---------------------------------- | ------ |
| Low        | Adreno 6xx or Mali-G5x, 3-4 GB     | TODO   |
| Mid        | Adreno 7xx or Mali-G7xx, 6-8 GB    | TODO   |
| High phone | recent flagship                    | TODO   |
| Tablet     | Galaxy Tab S-class or Pixel Tablet | TODO   |

Measured numbers (TODO, per grid size and device): preview frame time,
generation time, peak JS/GPU memory.

## Design constraints

- No `SharedArrayBuffer`: the build must stay statically hostable without
  COOP/COEP headers.
- No hidden mutable state in the kernel; every call is a function of its
  arguments.
- Scene edits go through the store so undo, autosave and revision-based
  invalidation stay consistent.
- Large binary data never goes into the scene JSON.
- Legacy round-trips are byte-identical for supported files; the Python tools
  under `tools/formats/` are the executable specification and the Rust codec
  must stay compatible with them.
