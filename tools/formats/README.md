# tools/formats — legacy landscape format tools

Standalone Python readers, writers and validators for the legacy landscape
format family used by VistaScape. They are the executable specification for the
Rust codecs: a file that these tools round-trip byte-identically should also
round-trip through the app.

No installed application, sample library or private data is needed. Every tool
takes the files you give it; nothing reads a fixed installation directory.

## Requirements

- Python 3.10 or newer
- NumPy (all tools)

Optional: Pillow is only needed if you extend the image helpers; the current
tools do not import it.

```sh
python3 -m pip install numpy
```

## Tools

| Tool | What it does |
| --- | --- |
| `v4s.py` | Read/write `.V4S` scenes, `.SCM` colour schemes and `.DEM` landscapes (both the VP4 and the older `Vista DEM File` variant). `check FILE…` parses and re-writes, comparing bytes. `dump FILE DIR` writes `scene.json` (named header fields, colour tables, section metadata) plus raw grids (`heights.bin`, `colormap.bin`, `shademap.bin` int16 LE; `clouds.bin` u8; row-major, row = Y). `build DIR FILE` is the inverse. `info FILE` prints the header. `fields-md FILE…` prints a header table with the values found in the given files. |
| `v4s_fields.py` | The authoritative header field tables (`VP4_FIELDS`, `VISTA_FIELDS`, colour slots and attribute bytes). Edit the table here, not a generated document. |
| `cld.py` | Read/write the PCX form of a `.CLD` cloud pattern. `check FILE…` round-trips; `info FILE` reports dimensions, value range and palette. The raw form is a plain 64 KiB byte file. |
| `asciiz.py` | Parse the elevation exports: ASCII Z, Surfer 6 GRD and DXF polyface meshes. `asciiz.py FILE` prints a summary. |
| `make_scene.py` | Build a small VP4 test scene with chosen header fields and colours, for scripted renders. It needs a base scene and a heights scene; there is no bundled sample. |
| `validate_parameters.py` | Check `docs/parameters.json` against `v4s_fields.py`: every header field is accounted for, quoted offsets/types match, and every script command exists in the app's command table. |

## Common commands

Verify that a scene parses and re-encodes to the same bytes:

```sh
python3 tools/formats/v4s.py check scene.v4s
```

Inspect and edit a scene as JSON plus raw grids:

```sh
python3 tools/formats/v4s.py info scene.v4s
python3 tools/formats/v4s.py dump scene.v4s scene-dir
# edit scene-dir/scene.json or the .bin grids
python3 tools/formats/v4s.py build scene-dir rebuilt.v4s
```

Build a test scene with a chosen field and colour:

```sh
python3 tools/formats/make_scene.py out.v4s \
  --base base.scm --heights heights.v4s \
  --set haze=1000 --set sun_azimuth=90 \
  --color sky=255,0,0
```

The script `LoadLandscape <file>` argument is a single word, so give the test
scene a path without spaces.

Check a cloud pattern:

```sh
python3 tools/formats/cld.py info pattern.cld
python3 tools/formats/cld.py check pattern.cld
```

Validate the parameter catalogue:

```sh
python3 tools/formats/validate_parameters.py
```

## Format rules

The specifications live in [`docs/formats/`](../../docs/formats/):

- [v4s.md](../../docs/formats/v4s.md) — header layout, sections, compression,
  colours, textures and path.
- [scm.md](../../docs/formats/scm.md) — colour schemes.
- [dem.md](../../docs/formats/dem.md) — older landscape container, height
  imports/exports and region assembly.
- [cld.md](../../docs/formats/cld.md) — cloud patterns.
- [scr.md](../../docs/formats/scr.md) — scripts.

## Conventions

- All multi-byte values follow the container's byte order: little-endian for
  the VP4 header, big-endian for the older `Vista DEM File` header, except the
  documented little-endian exceptions.
- Grids are row-major with row 0 the southernmost row (`y = row × dy`).
- Colour-table slots are fixed by the format; `v4s_fields.COLOR_SLOTS` is the
  name table.
- A `.SCM` is the same container without a grid. A `.DEM` is the older variant
  of the landscape container, not a USGS DEM.
- Do not hand-edit generated files in the app (`schema.gen.ts`,
  `v4s_fields.rs`, quality presets); change the source table and regenerate.

## Tests

The tools have no test suite of their own. Use `check` on files whose expected
bytes you trust, and run the app's Rust and TypeScript suites for the codec
implementations:

```sh
cargo test --manifest-path web/kernel/Cargo.toml --lib
npm test --prefix web -- tests/unit/v4s.test.ts
```
