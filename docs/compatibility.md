# Compatibility with legacy landscape files

VistaScape reads and writes a family of legacy landscape formats for
interoperability with existing scene libraries. It is not affiliated with or
endorsed by the vendor of the legacy application, and it ships no assets,
manual text or sample scenes from that application.

## Supported files

| Extension | Format | Read | Write | Notes |
| --- | --- | --- | --- | --- |
| `.vscape` | Native scene archive | yes | yes | Lossless, content-addressed ZIP; see [scene-format.md](scene-format.md). The recommended working format. |
| `.V4S` | Legacy landscape, `VP4 DEM File` magic | yes | yes | Full scene: header, colours, attributes, heights, colour/shade maps, palette, clouds, names, path and texture table. Written byte-compatibly where a document comes from a legacy file. |
| `.V4S` | Legacy landscape, `Vista DEM File` magic | yes | yes | The older variant. Read fully; ordinary export upgrades the container to the `VP4` variant so no fields are lost. |
| `.SCM` | Legacy colour scheme | yes | yes | Header plus colour table, attributes, optional texture table and background name; no grid. File ▸ Open applies colours and attributes only. |
| `.DEM` | Legacy landscape in the older variant | yes | yes | Same container as the `Vista DEM File` variant. Not a USGS DEM. |
| `.CLD` | Legacy cloud pattern | yes | yes | A raw 64 KiB, 256 × 256 density bitmap. Some legacy samples are actually PCX images; the import path can decode both. |
| `.SCR` | Legacy script | yes | yes (path export) | Text command scripts and the frame-list form written by Export path. See [formats/scr.md](formats/scr.md). |
| `.TGA`, `.PCX`, `.BMP`, `.JPG`, `.PNG`, `.WEBP` | Images and texture maps | import | export | Used for the image window, backgrounds/foregrounds, cloud-pattern import and the texture library. PCX is read for textures and legacy images; PCX elevation export is not supported. |

The elevation importers also accept ESRI ASCII grids, USGS ASCII DEMs, 16-bit
PNG heightmaps, GeoTIFFs and raw `int16` data. These are modern interchange
formats, not legacy landscape files; see [formats/dem.md](formats/dem.md).

## What "compatible" means

- **Byte-identical round-trips.** For the supported sections, reading a file
  and writing it back without edits reproduces the input bytes. The Python
  tools in `tools/formats/` are the executable specification; the Rust codec
  and the app's exporters follow them.
- **Header semantics.** Field offsets, types, byte order, section table,
  row-compression flags and the older variant's gated parameter blocks are
  implemented as documented in [formats/v4s.md](formats/v4s.md).
- **Unknown data is preserved.** Fields the app does not interpret are carried
  through unchanged. A `.V4S` import keeps an opaque `importV4s` record so an
  unmodified save can reproduce the file.
- **Deliberate divergences are documented.** Where a legacy writer and reader
  disagree, the reader's expectation is written, so an exported file loads
  correctly. Examples: the older variant's heading sign and valley-width
  encoding, and the choice to export the ordinary `.V4S` as the `VP4` variant
  even when the document came from the older variant.
- **Non-destructive edits.** Vertical scale and sea level are document
  parameters. An export bakes them into the elevation rows and records the
  applied total so a legacy reader reproduces the intended surface, without
  modifying the stored source grid.

## Deliberate exclusions

Some legacy features are not part of this app:

- VR/stereo output, stereo image pairs and the 8-bit palette display;
- PCX image or elevation output (PCX frames are replaced by PNG);
- AVI/FLC/MPEG movie writers (WebM and MP4 are used instead);
- PCX elevation import, "view as elevations" and "view as ground colors";
- SDTS DEM transfer assembly.

The menus name an exclusion in the item label and give the supported
alternative in its tooltip. Nothing is a silent failure.

## Script compatibility

The script interpreter accepts the documented command vocabulary and reports
unknown commands as errors while continuing, as the legacy runner does. A few
commands are accepted but do nothing because their feature is out of scope
(stereo loaders, 8-bit display switches, sun/moon position setters). A script
that depends on those commands runs, with warnings, but does not reproduce the
dropped effect.

## Assets and provenance

- The app ships its own textures, icons and default scene. No image, scene,
  manual page or other asset from the legacy application is included.
- Texture names stored in a legacy scene are used as names only. If a name is
  absent from the bundled library, the texture picker reports it and the slot
  renders untextured; the app does not search a legacy installation.
- The `VP4 DEM File` and `Vista DEM File` magic strings are format constants
  required for interoperability. They are not product branding.

## If a file does not load

The readers accept only the documented magic strings. Common confusions:

- A **USGS DEM** is a text elevation format, not a legacy landscape. Use
  File ▸ Import ▸ USGS ASCII DEM.
- A **`.CLD`** is a raw density bitmap. A PCX file with that extension is a
  legacy sample; use Import image… to read it as a picture.
- A **`.SCR`** must start with `Vista Script File` on its first line.
- A file written by an unrelated tool with a legacy extension is rejected
  rather than guessed at.
