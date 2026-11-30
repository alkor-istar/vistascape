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

| Part | Contents |
| --- | --- |
| `settings` | Every catalog row of kind *setting*: camera, light, sky, terrain, water, trees, texture, render and image options. Defaults come from `schema.gen.ts`. |
| `colours` | 256 material slots, each RGB plus the five attribute bytes (Phong intensity/sharpness, flare intensity/radius, roughness). |
| `terrain` | The grid source (`generated` with parameters, or `imported` with a blob id) and an ordered, undoable edit log; `origin` records where an imported landscape was placed in a larger grid. |
| `objects` | Placed houses and trees (a cell and a rotation). |
| `roads`, `paints` | Road, water, beach and cleared cells written into the colour map. |
| `trees` | The four per-zone type lists. Zone masks and densities live in `settings`. |
| `path` | Animation path nodes and the raw path-settings words. |
| `textures` | The per-slot texture table: name, optional embedded blob, dimensions and Deformation. |
| `images` | Background and foreground overlay image references. |
| `cloudPatternBlobId` | The 256 × 256 cloud density bitmap. |
| `importV4s` | Opaque data needed to round-trip a legacy `.V4S` exactly. |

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

Terrain edits are stored, not baked: the edit log is replayed over the source
grid (or the imported blob) to produce the working grid. This keeps imported
data untouched and makes undo cheap and exact.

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
  smooth, erode, stretch, lake, river, vertical scale, sea level);
- colour and shade map construction, wave fields, tree and house placement
  and instancing, path expansion;
- elevation, ground-colour and DXF export.

The API is pure functions over typed arrays, with explicit transfer. Large
grids are moved rather than copied where possible: a batched pass hands the
kernel a private copy whose buffer may be detached. Long calls accept a
cancellation token and report progress. The worker never touches the DOM, and
the kernel keeps no hidden module state.

The same crate compiles natively, so `cargo test` exercises the codecs and
algorithms without a browser.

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
them. A spatial hash answers the neighbour query in constant time. The flag is
still off in the Enhanced defaults until the feature lands.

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

## Testing

- `npm run typecheck`, ESLint and Prettier cover the TypeScript.
- Vitest unit tests cover the store, codecs, derivations and screens.
- `cargo test` covers the kernel natively, including integration tests for the
  codecs, terrain generation and hostile input.
- The Playwright smoke suite drives the shell, the test bridge and a full
  render in headless Chromium with SwiftShader. It uses the app's default
  scene, so it needs no reference images or external data.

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
