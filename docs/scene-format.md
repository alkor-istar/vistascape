# Native scene format (`.vscape`)

`.vscape` is the app's lossless scene archive. It is a ZIP holding one JSON
document and the large binary sections that it references. It is not a legacy
format and has no relationship to the `.V4S` container beyond being able to
describe the same scene.

## Archive layout

```
scene.json                 the document (JSON, deflated)
blobs/<sha-256>.bin        one entry per referenced binary section (stored)
```

- `scene.json` is the document described below.
- `blobs/` holds the elevation grid, imported colour/shade maps, cloud pattern,
  overlay images and embedded textures.
- Blob names are the lowercase hexadecimal SHA-256 of the blob's bytes. The
  reader hashes every blob and rejects the archive if a name and its contents
  disagree, so a truncated or edited archive cannot silently produce a
  different landscape.
- Blobs are stored uncompressed; the grids are already compact and the browser
  ZIP writer does not spend time deflating them. `scene.json` is compressed
  normally.
- The archive contains only blobs the document references. Unreferenced blobs
  are not written.

A reader must not trust the ZIP's directory ordering or extra entries; unknown
entries are ignored.

## `scene.json`

The top-level object has `format: "vistascape/2"` (see [Versions](#versions))
and the following members.
Fields that a later app version added may be absent in an older file;
`migrateDocument` fills them from the current defaults. Unknown fields are
ignored, not rejected, unless the top-level `format` is unknown.

### `settings`

An object of named setting values. A value is a number, a string, or an array
of numbers/strings. The names and defaults are generated from the parameter
catalog (`docs/parameters.json` → `web/src/scene/schema.gen.ts`). Examples:

| Setting | Type | Meaning |
| --- | --- | --- |
| `camera_x`, `camera_y`, `camera_z` | number | Camera position in world metres. |
| `target_x`, `target_y`, `target_z` | number | Camera target. |
| `bank`, `heading`, `pitch` | number | Camera orientation in degrees. |
| `focal_length` | number | Lens factor F = focal_mm / 16 = 1 / tan(FOV / 2). |
| `grid_spacing` | number/array | Cell spacing in metres. |
| `vertical_scale`, `sea_level` | number | Non-destructive terrain transforms, baked on legacy export. |
| `wave_phase` | number | Wave phase in percent of a cycle. |
| `image_width`, `image_height` | number | Output size in pixels. |
| `targa_rle` | 0/1 | Sticky Targa run-length setting. |
| `random_seed`, `fractal_dimension`, `fractal_divisor`, `island_mode` | numbers/bools | Fractal generation. |

Missing settings take the catalog default. A setting that the catalog no
longer knows is dropped on read.

### `colours`

```json
{ "slots": [ { "rgb": [r, g, b], "attributes": {
  "phong_intensity": 0, "phong_sharpness": 0,
  "flare_intensity": 0, "flare_radius": 0, "roughness": 100 } } ] }
```

`slots` is 256 entries indexed by the legacy colour slot. The index meanings
are fixed by the format (sky, haze, horizon, trees, snow, cliffs, beach, water,
houses, roads, …); see [formats/v4s.md](formats/v4s.md#colours-section).

### `materials` (optional)

Editor metadata of the Materials panel. Slot colours and attributes stay in
`colours` (and reach `.V4S`); only the names, groups, locks and saved palettes
live here, and the legacy writers never read them.

```json
{ "names": { "51": "Lagoon" },
  "groups": [ { "id": "g1", "name": "Alpine", "slots": [42, 43, 44, 45] } ],
  "locked": [33],
  "palettes": [ { "id": "p1", "name": "Moss", "colours": [[34, 60, 20]] } ] }
```

`names` is keyed by slot number (a user name overrides the catalogue name),
`locked` slots are skipped by multi-slot writes (paste, Spread, Gradient,
relative edits), `groups` are user selections and `palettes` are swatch lists
saved from an import. Every part is optional; malformed parts are dropped on
read.

### `terrain`

```json
{ "source": { "kind": "generated", "seed": 1, "size": "large",
              "roughness": 100, "featureSize": 8, "island": false },
  "edits": [ { "kind": "smooth" } ],
  "stretch": { "divisor": 4, "afterEdit": 1 },
  "origin": [0, 0] }
```

- `source.kind = "generated"` carries the generator parameters; `source.kind =
  "imported"` carries `blobId`, buffer `width`/`height` and the elevation
  range.
- `edits` is an ordered log of deterministic grid operations: `fractalize`,
  `stretch`, `smooth`, `erode`, `enlargeAll`, `enlargeSection`, `shrink`,
  `brush`, `smudge`, `verticalScale`, `refine`, `carve`, `water`. Replaying
  the log over the source produces the working grid; the grid itself is never
  stored in the JSON.
  A `vistascape/2` file whose log holds a kind this build does not know is
  refused with a message naming the kind; a `vistascape/1` file has such an
  entry dropped (no `vistascape/1` writer produced one).
- `stretch` is the optional non-destructive Stretch parameter. The derivation
  replays one temporary `stretch` edit with this feature size inside the log,
  after the first `afterEdit` entries and before any later ones (so edits made
  after setting it are not warped again; absent `afterEdit` means after every
  edit, which is how older files read). The renderer, topo map, trees, water
  tools and exports all see the warped grid without an entry in `edits`. It
  applies in Classic and Enhanced alike, so a file shows the same terrain in
  both; while it is set, Classic's destructive Stretch is unavailable and the
  Stretch controls offer "Clear stretch" instead. The valley model stays in
  `settings`, so changing it re-warps the same landscape; a `.V4S` export
  carries no field for this (its elevation section is the derived grid).
- `origin` is the working cell where an imported landscape was placed in a
  larger fixed-size grid. It is display provenance; the placement is already
  baked into the grid.

### `objects`, `roads`, `paints`

- `objects`: `{ "type": "house1" | … | "pine", "cell": [col, row],
  "rotation": degrees }`.
- `roads`: `{ "cell": [col, row], "slot": 0x58…0x5b }`.
- `paints`: `{ "cell": [col, row], "slot": 0x33 | 0x32 | 0 }` for water, beach
  and the one-cell clear. Roads and paints are colour-map overlays, not separate
  geometry.

### `trees`

`{ "zoneLists": [16 numbers] }`: four type slots for each of the four zones.
Each entry is a type bit (1 palm, 2 oak, 4 cactus, 8 pine) or 0. The zone masks
and densities are in `settings`.

### `path`

```json
{ "settingsWords": [ ...20 numbers... ],
  "nodes": [ { "x": 0, "y": 0, "z": 0,
               "targetX": 0, "targetY": 0, "targetZ": 0,
               "speed": 3000, "targetState": 0,
               "roll": 0, "rollAux": 0 } ] }
```

`settingsWords` is the legacy path-settings block (node count followed by
vehicle/path options). `targetState` is 0 = none, 1 = set, 2 = explicitly
unset. A node's `z` is its altitude; the path expansion derives headings,
pitches and banks.

### `textures`

```json
[ { "slot": 44, "name": "Texture/Ground/Rock.tga",
    "blobId": "…" | null, "width": 128, "height": 128,
    "deformation": 100 } ]
```

One entry per used texture slot. `blobId` is present when the texture pixels
are embedded; otherwise the name is looked up in the bundled library. `name`
is informational and may be a legacy path.

### `images`

```json
{ "background": { "blobId": "…", "width": 1024, "height": 768, "name": "…" } | null,
  "foreground": { … } | null }
```

Overlay images for the Image screen. Their pixels are blobs.

### `cloudPatternBlobId`

A blob id for the 256 × 256 cloud density bitmap, or `null` for the generated
default.

### `importV4s`

An opaque object holding the parts of a legacy `.V4S` that the document does
not model directly, so that an unmodified round-trip can reproduce the source
file: the header values not represented as settings, the imported colour/shade
map blobs and section offsets, and similar carry-through data. New scenes have
`null`. Applications that are not reproducing a legacy file may ignore it.

## Reading and writing

1. Unzip the archive.
2. Read `scene.json` and check the top-level `format` against the versions
   this build reads. A newer `vistascape/N` is refused with a message saying
   the file needs a newer app; any other value is refused as not a scene.
3. For every `blobs/*` entry, verify the SHA-256, then store the bytes in the
   blob store.
4. Validate the document shape, then migrate missing fields from the defaults.
5. Writing always produces the current format (`vistascape/2`), whatever
   version was read. Writing is otherwise the inverse: collect the blob ids the document references,
   fetch each blob, verify it exists, and write `scene.json` plus the blobs.

An archive is self-contained: opening it on another machine needs no external
files, and no path in `scene.json` is resolved against the local filesystem.
The only names that may be looked up externally are texture names, and only
when the corresponding slot has no embedded blob.

## Compatibility rules

- The format tag changes when the document shape changes incompatibly, or
  when a document may carry data an older reader would silently drop. A newer
  archive is rejected with a clear message rather than half-read.
- Additive changes keep the old tag: a new optional member is filled from the
  defaults when absent, so older archives open.
- Blob bytes are immutable. A change to a section produces a new blob id, and
  the sweeper eventually removes the old one.
- The JSON is not canonicalised: field order and whitespace are not part of
  the contract, and two writers may produce different bytes for the same
  document.

## Versions

| Format | Reads | Change |
| --- | --- | --- |
| `vistascape/1` | yes (migrated) | The first document format. |
| `vistascape/2` | yes (written) | Same shape as `vistascape/1`. The edit log may hold kinds a `vistascape/1` reader does not know (erosion, refinement), so those readers refuse the file instead of dropping the edits. |

Reading a `vistascape/1` file needs no field changes: the document is read as
is and re-tagged `vistascape/2`, so saving it writes the current format. An
app that only reads `vistascape/1` refuses a `vistascape/2` file.
