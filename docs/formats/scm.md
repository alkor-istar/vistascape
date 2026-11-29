# SCM — Legacy colour scheme

`.SCM` is a legacy colour scheme: a landscape container
([v4s.md](v4s.md)) with no elevation grid. It carries the full header, the
colour table, the colour attributes, an optional texture table and the
background name. The header is a snapshot of the settings at save time, but the
two legacy load paths apply it differently.

**Tooling:** [`tools/formats/v4s.py`](../../tools/formats/v4s.py) reads and
writes `.SCM` with the same codec as `.V4S`; `check` verifies a byte-identical
round trip.

## Layout

| Offset | Size | Content | Notes |
| --- | --- | --- | --- |
| 0x000 | 0x400 | header | magic `VP4 DEM File`; `has_landscape = 0`; all grid section offsets 0 |
| 0x400 | 0x400 | colours | `ofs_colors = 0x400` |
| 0x800 | 0x500 | attributes | `ofs_attributes = 0x800` |
| 0xd00 | 0x19400 + blobs | texture table (optional) | `ofs_objects`, at 0xd00 when present |
| after the table (0xd00 when absent) | 0x80 | background name | `ofs_background_name` |

Without textures the file is 0xd80 = 3,456 bytes. The texture table is written
when any of the 256 slots carries a texture; the save prompt chooses embedded
pixels or names only, exactly as for a landscape. A scheme with no textures has
`ofs_objects = 0`.

The header is written from the live settings even though a scheme load ignores
most of them. The writer sets the landscape, heights, colour-map, shade-map,
cloud and path flags clear and the colours+attributes flag set. It writes no
palette, clouds, foreground name or path.

## Loading semantics

There are two distinct behaviours, and they are not interchangeable.

### Open as a colour scheme

`File ▸ Open` on a `.SCM` (or `File ▸ Load Color Scheme…`) applies:

- the colour table and the colour attributes;
- the texture table, when present;
- nothing else.

Camera, target, image size, haze, sky, sun, terrain, trees, quality and grid
spacing keep their current values, and the grid is untouched. A scheme header
that contains camera or light values is a snapshot only.

A reader may first try the older "Vista DEM File" colour-map form: if the magic
is the older one, the header's colour table is read and the load is done.

### Full settings layer

Loading a `.SCM` through the script `LoadLandscape` (or through a path that
treats it as a landscape) applies every header field, including camera, image
size, light and sky. The terrain is kept because `has_landscape = 0` stops the
reader before the grid sections, but the grid spacing fields are taken from the
file.

A `.SCM` loaded as an older colour map (`LoadScheme`/`LoadCMap`) is a different
reader: it takes only the colour table from an old-format `Vista DEM File`.
Given a VP4 `.SCM` it would fail silently.

## Writing

`File ▸ Save Color Scheme…` writes:

1. the header, from the current settings;
2. the colour table and attributes;
3. the texture table, if any slot is used;
4. the background name.

The ordinary saved file therefore carries the current camera and image size
even though a scheme load will not apply them. This is the legacy behaviour and
is preserved for compatibility.

## Compatibility notes

- The colour table and attributes are byte-for-byte compatible with the same
  sections in a `.V4S`.
- A scheme is a settings layer over the open landscape. The app keeps the
  open landscape's base grid spacing on a scheme load, which matches the
  colour-scheme path and avoids compounding a resize factor on reload.
- Export from the app's scene model writes the same sections, including the
  texture table when the scene carries textures.
- The scheme's background name is informational and is not resolved against
  the local filesystem.

## Validation

The same rules as [v4s.md](v4s.md#validation) apply. In addition, a scheme
with `has_landscape = 1` and non-zero grid offsets is a landscape file with an
`.SCM` extension, not a colour scheme; readers should treat it by its content.
