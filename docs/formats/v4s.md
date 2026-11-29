# V4S — Legacy landscape scene

`.V4S` is the scene container of the legacy landscape format family. It holds a
header (camera, light, sky, terrain, tree and render settings), the colour
table, per-colour attributes, the elevation grid, the per-cell colour and shade
maps, the palette, the cloud pattern, background/foreground image names, the
animation path and the per-slot texture table. Every section except the header
is optional.

A `.SCM` colour scheme is the same container with the header, colours,
attributes, optional texture table and background name but no grid
([scm.md](scm.md)). A legacy `.DEM` landscape is the older variant of the same
container ([dem.md](dem.md)).

**Tooling:** [`tools/formats/v4s.py`](../../tools/formats/v4s.py) reads and
writes both variants (`check`, `dump`, `build`, `info`, `fields-md`).
[`make_scene.py`](../../tools/formats/make_scene.py) writes a small test scene
with chosen header fields and colours. See
[tools/formats/README.md](../../tools/formats/README.md).

## Variants

The magic string at offset 0 selects the variant:

| Magic (0x00, 32 bytes, NUL-padded) | Variant | Byte order | Header | Used by |
| --- | --- | --- | --- | --- |
| `VP4 DEM File` | VP4 | little-endian | 0x400 bytes with a section offset table | `.V4S` landscapes, `.SCM` schemes |
| `Vista DEM File` | Vista | big-endian header, VP4-style rows | 0x800 bytes; elevation rows start at 0x800 | older `.V4S`/`.DEM` landscapes |

Any other magic is rejected ("not a legacy landscape scene"). A USGS DEM is a
text elevation format and is not accepted here.

## File layout

The VP4 file is written back to back in this order:

```
0x000  header (0x400)                        always
       colours        0x400                  ofs_colors
       attributes     0x500                  ofs_attributes
       objects        0x19400 + blobs        ofs_objects
       elevation rows                        ofs_heights
       colour-map rows                       ofs_colormap
       shade-map rows                        ofs_shademap
       palette        0x400                  ofs_palette
       clouds         256 rows               ofs_clouds
       cloud colours  0x400                  ofs_cloud_colors
       background name 0x80                  ofs_background_name
       foreground name 0x80                  ofs_foreground_name
       path           0x50 + 0x9c40          ofs_path
```

A section that is absent has offset 0. Writers emit the header first with zero
offsets, append the sections, then rewrite the header with the real offsets.
Readers use the offsets and ignore gaps. The `.SCM` writer emits header,
colours, attributes, the optional texture table and the background name only.

## Header strings

| Offset | Size | Field | Notes |
| --- | --- | --- | --- |
| 0x00 | 0x20 | magic | `VP4 DEM File` or `Vista DEM File`, NUL-padded |
| 0x20 | 0x20 | name | landscape name, at most 0x1f characters plus NUL |
| 0x40 | 0x40 | description | free text, at most 0x3f characters plus NUL |

## VP4 header fields

The table lists every named header field. Bytes not covered by a field are
reserved and written as zero: `0xcc–0xeb`, `0x1ec`, `0x2fc` and `0x35c–0x3ff`.
Offset 0x000–0x07f holds the strings above.

| Offset | Type | Field | Meaning |
| --- | --- | --- | --- |
| `0x080` | i32 | `compression` | bit0 = rows compressed; bits 24-26 = byte-scramble mode (saver only; loader cannot undo a non-zero mode) |
| `0x084` | i32 | `has_landscape` | 1 = elevation/colour data present; 0 = colour scheme only (.SCM) |
| `0x088` | i32 | `width` | grid columns |
| `0x08c` | i32 | `height` | grid rows |
| `0x090` | i32 | `version` | constant 1 |
| `0x094` | i32 | `origin_x` | map origin, metres (UTM easting for USGS DEMs) |
| `0x098` | i32 | `origin_y` | map origin, metres (UTM northing) |
| `0x09c` | i32 | `origin_z` |  |
| `0x0a0` | f32 | `grid_dx` | metres between columns |
| `0x0a4` | f32 | `grid_dy` | metres between rows |
| `0x0a8` | f32 | `grid_dz` | elevation unit, metres |
| `0x0ac` | i32 | `ofs_colors` | section: colour table (0x400) |
| `0x0b0` | i32 | `ofs_attributes` | section: colour attributes (0x500) |
| `0x0b4` | i32 | `ofs_objects` | section: object table (0x19400 + blobs) |
| `0x0b8` | i32 | `ofs_heights` | section: elevation rows |
| `0x0bc` | i32 | `ofs_colormap` | section: per-cell colour map rows |
| `0x0c0` | i32 | `ofs_shademap` | section: per-cell shade map rows |
| `0x0c4` | i32 | `ofs_palette` | section: 256 x 0RGB palette (0x400) |
| `0x0c8` | i32 | `ofs_path` | section: animation path (0x50 + 0x9c40) |
| `0x0ec` | f32 | `camera_x` | frame-line X |
| `0x0f0` | f32 | `camera_y` | frame-line Y |
| `0x0f4` | f32 | `camera_z` | frame-line Z |
| `0x0f8` | f32 | `target_x` | camera target X (m) |
| `0x0fc` | f32 | `target_y` | camera target Y (m) |
| `0x100` | f32 | `target_z` | camera target Z (m) |
| `0x104` | f32 | `camera_height` | CameraHeight (int global stored as float) |
| `0x108` | f32 | `bank` | Bank |
| `0x10c` | f32 | `heading` | Heading |
| `0x110` | f32 | `pitch` | Pitch |
| `0x114` | f32 | `focal_length` | FocalLength |
| `0x118` | i32 | `camera_lock_x` | Camera screen X lock (camera and target X move together) |
| `0x11c` | i32 | `camera_lock_y` | Camera screen Y lock |
| `0x120` | i32 | `camera_lock_z` | Camera screen Z lock |
| `0x124` | i32 | `auto_exposure` | Auto exposure (Camera / Image screens) |
| `0x128` | i32 | `sun_azimuth` | SunAzimuth (float global truncated to int) |
| `0x12c` | i32 | `sun_declination` | SunDeclination (float global truncated to int) |
| `0x130` | i32 | `contrast` | SetColorContrast |
| `0x134` | i32 | `exposure` | SetColorExposure / SetColorBrightness |
| `0x138` | i32 | `exaggeration` | ExagerationOn/Off |
| `0x13c` | i32 | `shadows` | ShadowsOn/Off |
| `0x140` | i32 | `lighting_roughness` | LightingRoughness |
| `0x144` | i32 | `sky` | SkyOn/Off |
| `0x148` | i32 | `horizon` | HorizonOn/Off |
| `0x14c` | i32 | `haze` | Haze |
| `0x150` | i32 | `clouds` | CloudOn/Off |
| `0x154` | i32 | `cloud_size` | cloud feature divisor: X=2, L=4, M=8, S=16 (cloud attributes S/M/L/X) |
| `0x158` | i32 | `cloud_detail_scale` | 11 when CloudTextureOn; read by the cloud generator |
| `0x15c` | i32 | `cloud_detail` | fractal detail in clouds: 0 = off (CloudTextureOff), CloudTextureOn = 6 |
| `0x160` | i32 | `cloud_threshold_lo` | derived: (100-coverage)*255/100 - (100-sharpness)/2 |
| `0x164` | i32 | `cloud_threshold_hi` | derived: (100-coverage)*255/100 + (100-sharpness)/2 |
| `0x168` | i32 | `cloud_altitude` | CloudAltitude (m) |
| `0x16c` | i32 | `cloud_coverage` | CloudDensity (%; 0-100) |
| `0x170` | i32 | `cloud_sharpness` | CloudHardness (0-100) |
| `0x174` | i32 | `cloud_edge_brightness` | cloud attributes: Brightness of cloud edges |
| `0x178` | i32 | `ofs_clouds` | section: cloud bitmap, 256 rows x 256 |
| `0x17c` | i32 | `ofs_cloud_colors` | section: cloud colours (0x400) |
| `0x180` | i32 | `stars_moon` | Sky: Stars and moon button (switching on also darkens the sky-haze colour) |
| `0x184` | i32 | `stars_moon_render` | set with stars_moon; the flag the renderer reads |
| `0x188` | f32 | `moon_distance` | constant 3.8e8 m |
| `0x18c` | i32 | `moon_size` | Sky: Moon size (0-99) |
| `0x190` | f32 | `moon_pos_x` | moon position vector (Moon position widget) |
| `0x194` | f32 | `moon_pos_y` |  |
| `0x198` | f32 | `moon_pos_z` |  |
| `0x19c` | f32 | `moon_rotation_x` | MoonRotation |
| `0x1a0` | f32 | `moon_rotation_y` | MoonRotation |
| `0x1a4` | f32 | `moon_rotation_z` | MoonRotation |
| `0x1a8` | f32 | `sun_distance` | constant 1.5e11 m |
| `0x1ac` | i32 | `sun_size` | Sky: Sun size (0-99) |
| `0x1b0` | f32 | `sun_pos_x` | derived from sun azimuth A / declination D: -d*cos D*sin A |
| `0x1b4` | f32 | `sun_pos_y` | d*cos D*cos A |
| `0x1b8` | f32 | `sun_pos_z` | d*sin D |
| `0x1bc` | f32 | `sun_rotation_x` | SunRotation |
| `0x1c0` | f32 | `sun_rotation_y` | SunRotation |
| `0x1c4` | f32 | `sun_rotation_z` | SunRotation |
| `0x1c8` | i32 | `snow_line` | SnowLine |
| `0x1cc` | i32 | `tree_line` | TreeLine |
| `0x1d0` | i32 | `dither` | Dither |
| `0x1d4` | i32 | `valley_effect` | Terrain: Valley effect on/off |
| `0x1d8` | i32 | `valley_strength` | Terrain: Valley strength |
| `0x1dc` | i32 | `valley_width` | Terrain: Valley width (m) |
| `0x1e0` | i32 | `cliffs` | EnableCliffs/DisableCliffs |
| `0x1e4` | i32 | `cliff_threshold` | CliffThreshold (deg) |
| `0x1e8` | i32 | `cliff_strata` | CliffStrataOn=2 / Off=1 |
| `0x1f0` | f32 | `strata_dir_x` | strata stacking direction, unit vector ? |
| `0x1f4` | f32 | `strata_dir_y` |  |
| `0x1f8` | f32 | `strata_dir_z` |  |
| `0x1fc` | i32 | `cliff_strata_thickness` | CliffStrataThickness |
| `0x200` | i32 | `cliff_strata_warp` | CliffStrataWarp (also 'Temporary') |
| `0x204` | i32 | `sea_level` | SeaLevel / Enlarge / GenerateFractal |
| `0x208` | i32 | `waves` | Water: Waves on/off |
| `0x20c` | f32 | `wave_length` | WaveLength |
| `0x210` | f32 | `wave_speed` | WaveSpeed (frames per cycle) |
| `0x214` | f32 | `wave_amplitude` | WaveAmplitude (% of length) |
| `0x218` | f32 | `wave_phase` | WavePhase (% of cycle; advances 100/speed per frame) |
| `0x21c` | f32 | `wave_source` | WaveSource (deg) |
| `0x220` | i32 | `tree1_density` | Tree1Density |
| `0x224` | i32 | `tree2_density` | Tree2Density |
| `0x228` | i32 | `tree3_density` | Tree3Density |
| `0x22c` | i32 | `tree4_density` | Tree4Density |
| `0x230` | i32 | `tree1_size` | TreePalmSize |
| `0x234` | i32 | `tree2_size` | TreeOakSize |
| `0x238` | i32 | `tree3_size` | TreeCactusSize |
| `0x23c` | i32 | `tree4_size` | TreePineSize |
| `0x240` | i32 | `tree_zone1_types` | zone 1 tree types, bitmask (Tree1<T>On/Off, tree selection dialog) |
| `0x244` | i32 | `tree_zone2_types` |  |
| `0x248` | i32 | `tree_zone3_types` |  |
| `0x24c` | i32 | `tree_zone4_types` |  |
| `0x250` | u8 | `tree_zone1_list_0` | derived: zone 1 type list, 4 slots filled from tree_zone1_types bits (Palm 1, Oak 2, Cactus 4, Pine 8) |
| `0x251` | u8 | `tree_zone1_list_1` |  |
| `0x252` | u8 | `tree_zone1_list_2` |  |
| `0x253` | u8 | `tree_zone1_list_3` |  |
| `0x254` | u8 | `tree_zone2_list_0` | derived: zone 2 type list |
| `0x255` | u8 | `tree_zone2_list_1` |  |
| `0x256` | u8 | `tree_zone2_list_2` |  |
| `0x257` | u8 | `tree_zone2_list_3` |  |
| `0x258` | u8 | `tree_zone3_list_0` | derived: zone 3 type list |
| `0x259` | u8 | `tree_zone3_list_1` |  |
| `0x25a` | u8 | `tree_zone3_list_2` |  |
| `0x25b` | u8 | `tree_zone3_list_3` |  |
| `0x25c` | u8 | `tree_zone4_list_0` | derived: zone 4 type list |
| `0x25d` | u8 | `tree_zone4_list_1` |  |
| `0x25e` | u8 | `tree_zone4_list_2` |  |
| `0x25f` | u8 | `tree_zone4_list_3` |  |
| `0x260` | i32 | `trees` | TreeOn/Off |
| `0x264` | i32 | `tree_density_mean` | derived: mean of tree1..4_density |
| `0x268` | i32 | `tree_size_mean` | derived: mean of tree1..4_size |
| `0x26c` | i32 | `tree_detail` | TreeDetailLow=-1 / Medium=0 / High=1 / ... |
| `0x270` | u8 | `tree1_leaves` | TreeLeavesOn/Off (per type ?) |
| `0x271` | u8 | `tree2_leaves` |  |
| `0x272` | u8 | `tree3_leaves` |  |
| `0x273` | u8 | `tree4_leaves` |  |
| `0x274` | u8 | `tree1_bend` | 3D branch bending, palm (GUI sets all four) |
| `0x275` | u8 | `tree2_bend` | oak |
| `0x276` | u8 | `tree3_bend` | cactus |
| `0x277` | u8 | `tree4_bend` | pine |
| `0x278` | i32 | `tree_3d` | Tree2D=0 / Tree3D=1 |
| `0x27c` | i32 | `tree_texture` | TreeTextureOff=0 / On=2 |
| `0x280` | i32 | `texture_mode` | 3D surface detail mode: 0 off, 1 by altitude, 2 by shading |
| `0x284` | i32 | `texture_level` | 3D surface detail level (Off/Low/Medium/High/Ultra = 0-4) |
| `0x288` | i32 | `texture_preset_a` | set from texture_level (5,6,7,8,8) |
| `0x28c` | i32 | `texture_preset_b` | set from texture_level (4,5,6,7,7) |
| `0x290` | i32 | `fractal_texture_size` | FrTextureSize |
| `0x294` | i32 | `fractal_texture_depth` | FrTextureDepth |
| `0x298` | i32 | `horizontal_deformation` | Texture: Horizontal deformation |
| `0x29c` | i32 | `texture_large_roughness` | Texture: large-scale roughness |
| `0x2a0` | i32 | `texture_small_roughness` | Texture: small-scale roughness |
| `0x2a4` | i32 | `blend` | BlendOn/Off |
| `0x2a8` | i32 | `gouraud` | GShadeOn/Off |
| `0x2ac` | f32 | `vertical_scale` | VerticalScale |
| `0x2b0` | i32 | `landscape_size_mode` | Landscape size panel: 1 = Automatic, 2 = fixed size |
| `0x2b4` | i32 | `random_seed` | RandomSeed |
| `0x2b8` | i32 | `fractal_dimension` | FractalDimension |
| `0x2bc` | i32 | `fractal_divisor` | FractalDivisor |
| `0x2c0` | i32 | `island_mode` | IslandModeOn/Off |
| `0x2c4` | i32 | `ui_tool` | active topo-map click tool (control id; 0 = none) - UI state |
| `0x2c8` | i32 | `lock_palette` | LockPalette / LockUnPalette |
| `0x2cc` | i32 | `pixel_dither` | PixelDither amount |
| `0x2d0` | i32 | `pixel_dither_mode` | PixelDitherOrdered=1 / Random=2 |
| `0x2d4` | i32 | `antialiasing` | Image: Antialiasing |
| `0x2d8` | i32 | `phong` | Image: Phong hilites |
| `0x2dc` | i32 | `flare` | Image: Flare effects |
| `0x2e0` | i32 | `image_buffer_w` | derived: max(image_width, image_height) |
| `0x2e4` | i32 | `image_buffer_h` | derived: same as image_buffer_w |
| `0x2e8` | i32 | `image_width` | ImageSize w |
| `0x2ec` | i32 | `image_height` | ImageSize h |
| `0x2f0` | i32 | `view_width` | image window client size - UI state |
| `0x2f4` | i32 | `view_height` |  |
| `0x2f8` | i32 | `image_depth` | 24 = RGB display, 8 = Palettized display |
| `0x300` | i32 | `palette_colors` | Image: Palette colors (2-256) |
| `0x304` | i32 | `screen_redraw` | EnableScreen/DisableScreen/RedrawRate |
| `0x308` | i32 | `unused_header_b` | only loaded/saved |
| `0x30c` | i32 | `unused_header_c` | only loaded/saved |
| `0x310` | i32 | `lens_eye` | LensCenter=1 / Left=2 / Right=3 |
| `0x314` | i32 | `vr_image_separation` | VR: Image separation (px) |
| `0x318` | i32 | `lens_direction` | LensForward=5 / Port=7 / Starboard=8 |
| `0x31c` | f32 | `vr_camera_separation` | VR: Camera separation (m) |
| `0x320` | f32 | `unused_header_a` | only loaded/saved (3.0) |
| `0x324` | i32 | `anim_type` | Animation output type of the last animation (4 = PCX series ...) |
| `0x328` | i32 | `backface_culling` | BackFaceCullingOn/Off |
| `0x32c` | i32 | `bbox` | render bounding box on (BB button) |
| `0x330` | i32 | `bbox_x0` | bounding box, grid cells ? |
| `0x334` | i32 | `bbox_y0` |  |
| `0x338` | i32 | `bbox_x1` |  |
| `0x33c` | i32 | `bbox_y1` |  |
| `0x340` | i32 | `render_range` | RenderRange |
| `0x344` | i32 | `background` | BackgroundOn/Off/File |
| `0x348` | i32 | `foreground` | ForegroundOn/Off/File |
| `0x34c` | i32 | `ofs_background_name` | section: background file name (0x80) |
| `0x350` | i32 | `ofs_foreground_name` | section: foreground file name (0x80) |
| `0x354` | i32 | `targa_rle` | Save Targa: run-length compression |
| `0x358` | i32 | `jpeg_quality` | Save JPEG quality (25-100) |

## Vista header (older variant)

Offsets 0x000–0x07f are the same strings. Offsets 0x080–0x3ff are big-endian
dwords, except for the fields listed below; 0x400–0x7ff is the colour table
(same layout as the VP4 colours section), and elevation rows always start at
0x800 (the header's heights offset is not used).

`tools/formats/v4s_fields.py` holds the authoritative `VISTA_FIELDS` table,
including each field's `encoding` and parameter-block bit. The differences
from VP4 are:

- **Encodings.** Several fields store a transformed value:
  `trunc` (int32 holding a truncated float), `trunc_neg` (negated int, heading),
  `neg` (negated float, second heading copy), `mm` (focal length in millimetres;
  factor = mm / 16), `rev180` (sun azimuth stored as 180 − value), `div30`
  (valley width stored as value / 30) and `le` (a little-endian dword in an
  otherwise big-endian header).
- **Parameter blocks.** The flags dword at 0x84 has bit 0 for a landscape and
  section table, and bits 1–3 gating three parameter blocks. A field whose bit
  is clear is absent: a reader keeps its current value (this app uses the
  catalog default). A file with flags = 1 has only block 0 live; a full writer uses `0x8000001f` so every block is present.
- **Camera block.** The camera, target, bank, heading, pitch and focal length
  are int32 in the header, with focal length in millimetres and the heading
  negated on read. The same orientation values appear again as float32 near
  the end of the header, and that copy is applied last.
- **Little-endian exceptions.** The eight tree density/size dwords and the
  per-zone tree-list bytes are not byte-swapped.
- **Missing VP4 fields.** The older header has no exposure, contrast,
  camera-height, sun-position, JPEG-quality, animation-type, Phong, flare,
  antialiasing, cliff-strata or wave block. A reader keeps its current values
  for those. The older container also has no attribute section, so per-slot
  attributes do not survive a round trip through it. Ordinary `.V4S` export
  therefore always writes the VP4 variant, even for a document imported from
  the older one.
- **Writer/reader disagreement.** The legacy writer stored the heading
  un-negated and the valley width in metres, while its own reader expected the
  transformed forms. New writers store what the reader expects.

## Row compression

Bit 0 of `compression` selects compressed rows. Each row is a 2-byte
**big-endian** length followed by that many bytes of **PackBits** data:

- control byte *n* ≥ 0: copy the next *n*+1 bytes literally;
- *n* < 0 (0x80–0xff): repeat the next byte 1−*n* times (0x80 repeats 129).

The encoder emits literal runs until it finds three equal bytes, caps both run
kinds at 127, and writes a leftover repeat of one as a literal. The Python and
Rust codecs reproduce this exactly, so re-encoding is byte-identical.

**Elevation rows** are delta-coded before PackBits:

1. the first value as a big-endian int16;
2. one signed byte per following value holding the difference from the
   previous value (−127…127);
3. a difference outside that range is written as the escape byte 0x80 followed
   by the new absolute value as a big-endian int16.

**Colour-map and shade-map rows** are the row's int16 values in big-endian
order, PackBits only. **Cloud rows** are 256 bytes, PackBits only.

With bit 0 clear, elevation rows are little-endian int16 and colour/shade rows
are big-endian int16, `width × 2` bytes per row, with no length prefix.

Bits 24–26 of `compression` select a byte scramble (each byte rotated right by
that many bits). Only the legacy writer applied it and its reader could not
undo it; all files in circulation use 0, and writers should keep it 0.

## Grids

Rows run along Y, columns along X: `heights[row][col]` is the elevation at
world X = col × `grid_dx`, Y = row × `grid_dy` (metres), in units of
`grid_dz` metres.

| Grid | Type | Size | Meaning |
| --- | --- | --- | --- |
| heights | int16 | width × height | elevation units |
| colormap | int16 | width × height | low byte = colour slot, high byte = object code |
| shademap | int16 | width × height | low byte = shade 0–255; bit 0x100 = self-shadow; bit 0x200 = object shadow |
| clouds | uint8 | 256 × 256 | cloud density (0 = clear, 255 = dense) |

`width`/`height` include the grid's two-sample border. The common presets are
258, 514, 1026 and 2050 samples (2ⁿ + 2).

### Colour-map section (`ofs_colormap`)

One int16 per buffer sample, `(width + 2) × (height + 2)` entries, row-major.
The low byte is the colour-table slot (0–255); the high byte is an object code
(house 0x48–0x4b or a placed tree 0x3c–0x3f, 0 elsewhere). The stored slots are
the post-cliff map: a beach or ground cell steeper than the cliff threshold is
written as a cliff slot (0x2e–0x31), and the water slots 0x33–0x37 are never
reclassified.

### Colours section (0x400)

256 entries × 4 bytes `{0, R, G, B}`, indexed by colour slot:

| Index | Colour | Index | Colour |
| --- | --- | --- | --- |
| 0x19 | sky haze | 0x2e–0x31 | cliff 1–4 |
| 0x1a | haze | 0x32 | beach |
| 0x20 | horizon | 0x33–0x37 | water 1–5 |
| 0x21 | sky | 0x38–0x3b | under tree 1–4 |
| 0x22–0x25 | tree leaves: palm, oak, cactus, pine | 0x40–0x43 | bark: palm, oak, cactus, pine |
| 0x26–0x29 | bare 1–4 | 0x44–0x47 | house 1–4 |
| 0x2a–0x2d | snow 1–4 | 0x48–0x4b | under house 1–4 |
| 0x4c | clouds | 0x4d / 0x4e / 0x4f | sun / ambient / moon |
| 0x58–0x5b | road 1–4 | | |

### Attributes section (0x500)

256 entries × 5 bytes, indexed like the colours:
`phong_intensity, phong_sharpness, flare_intensity, flare_radius, roughness`.
A reader that finds the sky entry's sharpness byte zero substitutes 100/10 for
the sky entry's first two bytes.

### Texture table ("objects", `ofs_objects`)

This is not a list of placed objects. It is the per-colour-slot texture table:
256 entries × 0x194 bytes = 0x19400, followed by optional embedded pixel blobs.
The section is written only when at least one slot has its flag set.

| Entry offset | Type | Meaning |
| --- | --- | --- |
| 0x000 | u8 | present flag; holds the slot index itself, so slot 0 cannot carry a texture |
| 0x001 | u8 | unused, copied through |
| 0x002 | i16 | Deformation (UV jitter), default 100; road slots are forced to 0 |
| 0x004 | char[0x100] | texture path; empty means the slot is unused |
| 0x104 + 0x10·k | i32 | width of mip level k (k = 0…8) |
| 0x108 + 0x10·k | i32 | height of mip level k |
| 0x10c | i32 | level 0 only: size in bytes = w·h·6 |
| 0x110 + 0x10·k | i32 | pixel pointer; level 0 is the blob's file offset, higher levels are offsets inside the blob |

Pixels are 32-bit words `A<<24 | R<<16 | G<<8 | B`, top-down. Mips are an
alpha-weighted 2 × 2 box filter; level 0 is the full image. A names-only save
zeroes the flag, size and offset and reloads the file by name on open.

Texture names are decoded as Latin-1; characters above U+00FF are written as
`?`. A reader should treat an unrecognised Deformation value as 100 unless it
is a small plausible number.

### Palette and cloud colours (0x400 each)

256 × `{0, R, G, B}`. The palette is the 8-bit display palette; the cloud
colours tint the cloud layer.

### Background and foreground names (0x80 each)

NUL-terminated paths. They are informational on modern systems; a reader
should not resolve them against the local filesystem.

### Path (0x50 settings + 1000 nodes × 0x28)

The section is exactly 0x9c90 bytes: a 0x50-byte settings block followed by
1000 fixed-size nodes, then zero padding for unused nodes. The settings block
is a node count followed by 19 dwords of path/vehicle options (speed, spline
type, closed loop, vehicle, clearance, smoothness, display zoom, …). The
identified fields are:

| Node offset | Type | Field |
| --- | --- | --- |
| +0x00 | f32 | world X (m) |
| +0x04 | f32 | world Y (m) |
| +0x08 | f32 | altitude (m) |
| +0x0c | f32 | target X |
| +0x10 | f32 | target Y |
| +0x14 | f32 | target altitude |
| +0x18 | f32 | speed |
| +0x1c | i32 | target state: 0 none, 1 set, 2 explicitly unset |
| +0x20 | i32 | roll (signed) |
| +0x24 | i32 | roll auxiliary (frames or direction) |

The node positions and targets are floats, not integers. After reading, the
legacy application regenerates the derived spline points; the file stores raw
nodes only. Writers should zero unused nodes.

## Round-trip and export rules

- **Byte-identical round-trip.** `v4s.py check` parses and rebuilds a file and
  compares bytes. The bundled sections and compression are reproduced exactly;
  unknown header bytes are preserved.
- **Ordinary export is VP4.** `File ▸ Export ▸ VistaScape Scene (.V4S)` writes
  the VP4 variant even when the document was imported from the older variant,
  because the older container cannot carry attributes or VP4-only settings.
  `File ▸ Save Elevations Only…` keeps the document's variant.
- **Vertical scale and sea level are baked on export.** The stored grid is not
  modified. Elevation rows are written as `trunc(z × vertical_scale)` with the
  `-0x8000` sentinel skipped and int16 wrap; the header records the total the
  rows carry. Sea level is already present in the derived grid, and the header
  records the cumulative level. A reader must not apply either again.
- **Resizing changes spacing.** Enlarge/Shrink rewrite `grid_dx`/`grid_dy`;
  the saved header describes the grid it contains. Export substitutes the
  effective spacing when the edit log contains a resize.
- **Wave phase is read at save time.** A render advances the live phase; the
  header stores the phase at the moment of export so a reopened file continues
  from the same point.
- **Save Elevations Only** writes the header plus elevation rows (and, in the
  Vista variant, the colour table). It omits attributes, colour/shade maps,
  palette, clouds, cloud colours, texture table, names and path. A VP4
  heights-only file forces `has_landscape = 1`.
- **Unknown fields are carried through.** The app keeps a typed record and an
  opaque `importV4s` payload, so an unmodified import → export reproduces the
  source header and sections.

## Validation

A reader should reject a file when:

- the magic is neither legacy string;
- a section offset + size exceeds the file;
- a row length prefix exceeds the remaining bytes;
- a compressed row decodes to fewer bytes than the declared row width;
- the header declares a grid size that the section table cannot satisfy.

Writers should keep reserved header bytes zero, pad the path section to
0x9c90 bytes, and write `compression` with the scramble bits zero.

## Known gaps

- The Vista header's bounding-box field order and strata-direction semantics
  are named but not fully interpreted; they are preserved as opaque values.
- A placement of the texture table in a file that also has embedded blobs is
  supported by the reader, but few such files exist in circulation; the Python
  tool keeps the section raw and the Rust codec follows the layout above.
