# Scene parameter catalogue

This catalogue lists every scene parameter the app models, its location in the legacy `.V4S` header, the script commands that set it, its range, default and meaning. It is the human-readable companion to `docs/parameters.json`; both are inputs to the generated scene schema (`web/src/scene/schema.gen.ts`).

Rows marked *[derived]* are recomputed from other settings and are not stored as independent state. Rows marked *[constant]*, *[ui state]*, *[file structure]*, *[unused]* or *[dropped]* exist for round-trip compatibility and are not user-facing parameters.

## Conventions

- **Default** is the value a new scene starts with. A landscape loaded without a settings block gets generated values for its tree line and snow line, framed camera and target, and reset haze/roughness/polygon size.
- **Range** is what the script command or interface field accepts. "not clamped" means the value is stored as typed.
- **V4S** gives the header offset, type and field key; see [formats/v4s.md](formats/v4s.md).
- Integer script arguments are truncated to an integer where the target is an integer.
- Values with several components are shown in field order.

Groups: [Camera](#camera) · [Light](#light) · [Sun and moon](#sun-and-moon) · [Sky and haze](#sky-and-haze) · [Clouds](#clouds) · [Terrain colouring](#terrain-colouring) · [Cliffs and strata](#cliffs-and-strata) · [Water](#water) · [Trees](#trees) · [Texture and quality](#texture-and-quality) · [Render options](#render-options) · [Landscape grid](#landscape-grid) · [Fractal generation](#fractal-generation) · [Image and output](#image-and-output) · [Animation and script session](#animation-and-script-session) · [VR / stereo (dropped)](#vr--stereo-dropped) · [UI state](#ui-state) · [File structure](#file-structure) · [Port settings](#port-settings)

## Camera

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Camera X / Y / Z** (m)<br>`camera_position` | `0x0ec` f32 `camera_x`<br>`0x0f0` f32 `camera_y`<br>`0x0f4` f32 `camera_z` | `CameraX`, `CameraY`, `CameraZ`, `CameraXYZ`, `(frame line)` | any float | 3840, 0, 3505 | Viewpoint in world metres (X east = col × grid_dx, Y = row × grid_dy, Z up). Setting the position re-derives heading and pitch from the target; a locked axis is not changed. |
| **Target X / Y / Z** (m)<br>`target_position` | `0x0f8` f32 `target_x`<br>`0x0fc` f32 `target_y`<br>`0x100` f32 `target_z` | `TargetX`, `TargetY`, `TargetZ`, `TargetXYZ` | any float | 3840, 3840, 1306 | Point the camera looks at. Setting it re-derives heading and pitch; locked axes are not changed. |
| **Height above ground** (m)<br>`camera_height` | `0x104` f32 `camera_height` | `CameraHeight` | int | 100 | Height above the terrain used when the camera is placed on the map. Integer value, saved as a float. |
| **Bank** (deg)<br>`bank` | `0x108` f32 `bank` | `Bank`, `(frame line)` | any float | 0 | Roll about the view axis. |
| **Heading** (deg)<br>`heading` | `0x10c` f32 `heading` | `Heading`, `(frame line)` | (−180, 180] after a position/target change | 0 | View direction about the vertical axis. Derived from camera→target whenever either moves; can also be set directly. |
| **Pitch** (deg)<br>`pitch` | `0x110` f32 `pitch` | `Pitch`, `(frame line)` | any float | -29.7979 | View elevation angle. Derived from camera→target like heading. |
| **Focal length / field of view** (lens factor F)<br>`focal_length` | `0x114` f32 `focal_length` | `FocalLength`, `FieldOfView` | FieldOfView clamped to 1–172°; focal ≤ 0 → 1 | 2 | Stored as F = focal_mm / 16 = 1 / tan(FOV / 2). F = 2 ⇔ 32 mm ⇔ FOV 53.13°. `FocalLength n` stores n/16; `FieldOfView a` stores 1/tan(a/2). The integer focal length in millimetres (default 32) is derived. |
| **X / Y / Z locks**<br>`camera_locks` | `0x118` i32 `camera_lock_x`<br>`0x11c` i32 `camera_lock_y`<br>`0x120` i32 `camera_lock_z` | — | 0/1 | 0, 0, 0 | A locked axis keeps camera and target coordinate fixed when either is moved. |
| **Auto exposure**<br>`auto_exposure` | `0x124` i32 `auto_exposure` | — | 0/1 | 1 | Compensates exposure for the lighting properties. |

## Light

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Sun azimuth** (deg from north)<br>`sun_azimuth` | `0x128` i32 `sun_azimuth` | `SunAzimuth` | any float | -90 | Sun direction about the vertical. Float value; the file stores it truncated to int. Updates the sun position. |
| **Sun declination** (deg above horizon)<br>`sun_declination` | `0x12c` i32 `sun_declination` | `SunDeclination` | any float | 45 | Sun elevation. Float value; the file stores it truncated to int. |
| **Brightness**<br>`exposure` | `0x134` i32 `exposure` | `SetColorExposure`, `SetColorBrightness` | slider 0–255; field and script not clamped | 128 | Overall image brightness. |
| **Contrast**<br>`contrast` | `0x130` i32 `contrast` | `SetColorContrast` | slider 0–255; field and script not clamped | 192 | Image contrast. |
| **Exaggeration**<br>`exaggeration` | `0x138` i32 `exaggeration` | `ExaggerationOn`, `ExaggerationOff`, `ExagerationOn`, `ExagerationOff` | 0/1 | 0 | Exaggerated shading. |
| **Shadows**<br>`shadows` | `0x13c` i32 `shadows` | `ShadowsOn`, `ShadowsOff` | 0/1 | 1 | Terrain casts shadows. Gates the self-shadow precompute. Object shadows (trees and houses) are gated by the trees setting and polygon size 1, not by this. |
| **Irregularity**<br>`lighting_roughness` | `0x140` i32 `lighting_roughness` | `LightingRoughness` | int, not clamped | 100 | Lighting irregularity (increases apparent roughness). |

## Sun and moon

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Sun position vector** (m) *[derived]*<br>`sun_pos` | `0x1b0` f32 `sun_pos_x`<br>`0x1b4` f32 `sun_pos_y`<br>`0x1b8` f32 `sun_pos_z` | — | — | 106099998720, 0, 106099998720 | (−d·cos D·sin A, d·cos D·cos A, d·sin D) with d = sun_distance, A = azimuth, D = declination. |
| **Sun distance** (m) *[constant]*<br>`sun_distance` | `0x1a8` f32 `sun_distance` | — | — | 149999992832 | 1.5e11 m. |
| **Sun size** (× true size)<br>`sun_size` | `0x1ac` i32 `sun_size` | — | 0–99 (other values ignored) | 10 | Apparent size of the sun disc. |
| **Sun texture rotation** (deg)<br>`sun_rotation` | `0x1bc` f32 `sun_rotation_x`<br>`0x1c0` f32 `sun_rotation_y`<br>`0x1c4` f32 `sun_rotation_z` | `SunRotation` | — | 0, 0, 0 | Rotation of the sun's texture map. Advances by sun_rotation_speed every rendered frame. |
| **Sun rotation speed** (deg/frame)<br>`sun_rotation_speed` | — | `SunRotationSpeed` | — | 0, 0, 1 | Per-frame change of sun_rotation. Not saved in the V4S. |
| **Moon position vector** (m)<br>`moon_pos` | `0x190` f32 `moon_pos_x`<br>`0x194` f32 `moon_pos_y`<br>`0x198` f32 `moon_pos_z` | — | — | -268700000, 0, 268700000 | Moon direction × moon_distance (same convention as sun_pos); the only record of the moon's direction. Default = azimuth 90°, elevation 45°. `MoonPosition` is not implemented. |
| **Moon distance** (m) *[constant]*<br>`moon_distance` | `0x188` f32 `moon_distance` | — | — | 380000000 | 3.8e8 m. |
| **Moon size** (× true size)<br>`moon_size` | `0x18c` i32 `moon_size` | — | 0–99 (other values ignored) | 10 | Apparent size of the moon disc. |
| **Moon texture rotation** (deg)<br>`moon_rotation` | `0x19c` f32 `moon_rotation_x`<br>`0x1a0` f32 `moon_rotation_y`<br>`0x1a4` f32 `moon_rotation_z` | `MoonRotation` | — | 0, 0, 0 | Rotation of the moon's texture map. Advances by moon_rotation_speed every rendered frame. |
| **Moon rotation speed** (deg/frame)<br>`moon_rotation_speed` | — | `MoonRotationSpeed` | — | 0, 0, 1 | Per-frame change of moon_rotation. Not saved in the V4S. |
| **Stars and moon**<br>`stars_moon` | `0x180` i32 `stars_moon`<br>`0x184` i32 `stars_moon_render` | — | 0/1 | 0, 0 | Night sky: draws the moon and stars. Switching on also saves the sky-haze colour and sets it to (16, 16, 24); off restores it. Both fields are set together; the renderer reads stars_moon_render. |

## Sky and haze

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Sky**<br>`sky` | `0x144` i32 `sky` | `SkyOn`, `SkyOff` | 0/1 | 1 | Render the sky. |
| **Horizon**<br>`horizon` | `0x148` i32 `horizon` | `HorizonOn`, `HorizonOff` | 0/1 | 1 | Render the ground/ocean beyond the map (colour `horizon`). |
| **Haze density**<br>`haze` | `0x14c` i32 `haze` | `Haze` | int; a negative value is made positive | 100 | Haze density: blend toward the haze colours with distance. A legacy auto-haze helper could set haze = min(1 000 000 / camera–target distance, 10 000); the app does not expose it as a menu action. |

## Clouds

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Clouds**<br>`clouds` | `0x150` i32 `clouds` | `CloudOn`, `CloudOff` | 0/1 | 0 | Render the cloud layer (pattern = the clouds section, 256 × 256). |
| **Cloud coverage** (%)<br>`cloud_coverage` | `0x16c` i32 `cloud_coverage` | `CloudDensity` | 0–100 (clamped) | 40 | Fraction of sky covered. |
| **Cloud edge sharpness**<br>`cloud_sharpness` | `0x170` i32 `cloud_sharpness` | `CloudHardness` | 0–100 (clamped) | 50 | Hardness of cloud edges. |
| **Cloud thresholds** *[derived]*<br>`cloud_thresholds` | `0x160` i32 `cloud_threshold_lo`<br>`0x164` i32 `cloud_threshold_hi` | — | — | 128, 178 | t = (100 − coverage)·255/100 (int); lo = t − (100 − sharpness)/2, hi = t + (100 − sharpness)/2 — the pattern-value window from clear to full cloud. Recomputed whenever coverage or sharpness changes. |
| **Cloud altitude** (m)<br>`cloud_altitude` | `0x168` i32 `cloud_altitude` | `CloudAltitude` | int, not clamped | 4000 | Height of the cloud layer. |
| **Cloud edge brightness**<br>`cloud_edge_brightness` | `0x174` i32 `cloud_edge_brightness` | — | int | 20 | Brightness of cloud edges (lining). |
| **Cloud size**<br>`cloud_size` | `0x154` i32 `cloud_size` | — | 16 / 8 / 4 / 2 | 8 | Feature divisor for generating a cloud pattern (smaller = larger clouds). Used by Generate clouds, `CloudRandom` and `CloudNumber`; 0 is treated as 8. |
| **Cloud fractal detail**<br>`cloud_detail` | `0x15c` i32 `cloud_detail`<br>`0x158` i32 `cloud_detail_scale` | `CloudTextureOn`, `CloudTextureOff` | detail 0 = off; On sets detail 6, scale 11 | 6, 11 | Fractal detail added to the clouds. `cloud_detail` is the recursion depth cap; `cloud_detail_scale` is the screen-size threshold in pixels (11 when detail is on). |

## Terrain colouring

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Tree line** (m)<br>`tree_line` | `0x1cc` i32 `tree_line` | `TreeLine` | int, not clamped | 908 | Altitude above which tree colours/zones stop. A landscape loaded or generated without settings gets min + (max − min)/3 of its elevations. |
| **Snow line** (m)<br>`snow_line` | `0x1c8` i32 `snow_line` | `SnowLine` | int, not clamped | 1705 | Altitude above which snow colours are used. Default for a settings-less landscape: min + 2·(max − min)/3. |
| **Boundary roughness**<br>`dither` | `0x1d0` i32 `dither` | `Dither` | int | 100 | Roughness of the tree line and snow line boundaries. |
| **Valley effect**<br>`valley_effect` | `0x1d4` i32 `valley_effect` | — | 0/1 | 1 | Snow descends and trees ascend into valleys. |
| **Valley width** (m)<br>`valley_width` | `0x1dc` i32 `valley_width` | — | int | 200 | Width of the valley effect. |
| **Valley strength**<br>`valley_strength` | `0x1d8` i32 `valley_strength` | — | int | 100 | Strength of the valley effect. |

## Cliffs and strata

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Cliffs**<br>`cliffs` | `0x1e0` i32 `cliffs` | `EnableCliffs`, `DisableCliffs` | 0/1 | 1 | Steep areas use the cliff colours. |
| **Cliff threshold** (deg)<br>`cliff_threshold` | `0x1e4` i32 `cliff_threshold` | `CliffThreshold` | int, not clamped | 45 | Slope above which cliff colours apply. Also sets an internal step of max(1, (67 − threshold) / 3), which is not saved. |
| **Stratified cliffs**<br>`cliff_strata` | `0x1e8` i32 `cliff_strata` | `CliffStrataOn`, `CliffStrataOff` | 2 = strata, 1 = colour by slope | 1 | Cliff colours in strata bands or by slope. Default is 1 (colour cliffs by slope), not 2. A landscape in the older container has no such field, so it always colours cliffs by slope; this app keeps the catalog default. |
| **Strata thickness** (m)<br>`cliff_strata_thickness` | `0x1fc` i32 `cliff_strata_thickness` | `CliffStrataThickness` | int; 0 becomes 1 | 20 | Average strata thickness. |
| **Strata warp**<br>`cliff_strata_warp` | `0x200` i32 `cliff_strata_warp` | `CliffStrataWarp`, `Temporary` | 0 = none, 100 = nominal | 100 | Deformation of the strata. |
| **Strata stacking direction** (unit vector)<br>`strata_dir` | `0x1f0` f32 `strata_dir_x`<br>`0x1f4` f32 `strata_dir_y`<br>`0x1f8` f32 `strata_dir_z` | — | — | 0, 0, 1 | Normal of the strata planes; (0, 0, 1) = horizontal layers. Stored as (-cos D sin A, cos D cos A, sin D) in degrees; D = 90 gives (0, 0, 1). Changing it marks the colour and shade maps dirty. |

## Water

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Sea level** (m)<br>`sea_level` | `0x204` i32 `sea_level` | `SeaLevel` | — | 0 | Sinks the landscape by this many metres (an action on the grid; the value is kept). Reset to 0 by LoadLandscape and the landscape operations. |
| **Waves**<br>`waves` | `0x208` i32 `waves` | — | 0/1 | 1 | Render water with waves. |
| **Wave direction** (deg)<br>`wave_source` | `0x21c` f32 `wave_source` | `WaveSource` | any float | 45 | Direction the waves come from. |
| **Wave length** (m)<br>`wave_length` | `0x20c` f32 `wave_length` | `WaveLength` | 0 becomes 1; script 0 gives an infinite internal factor (80 / length) | 10 | Distance from crest to crest. |
| **Wave amplitude** (% of length)<br>`wave_amplitude` | `0x214` f32 `wave_amplitude` | `WaveAmplitude` | any | 10 | Wave height. |
| **Wave speed** (frames per cycle)<br>`wave_speed` | `0x210` f32 `wave_speed` | `WaveSpeed` | 0 → 1 | 25 | Animation speed of the waves. |
| **Wave phase** (% of cycle)<br>`wave_phase` | `0x218` f32 `wave_phase` | `WavePhase` | any | 0 | Current phase; advances by 100 / wave_speed every rendered frame. |

## Trees

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Trees**<br>`trees` | `0x260` i32 `trees` | `TreeOn`, `TreeOff` | 0/1 | 0 | Draw trees. `TreeNone` and `Tree<T>All` also clear it. |
| **2D / 3D trees**<br>`tree_3d` | `0x278` i32 `tree_3d` | `Tree2D`, `Tree3D` | 0 = 2D, 1 = 3D | 0 | Billboard or fractal 3D trees. |
| **3D tree detail**<br>`tree_detail` | `0x26c` i32 `tree_detail` | `TreeDetailLow`, `TreeDetailMedium`, `TreeDetailHigh`, `TreeDetailUltra` | −1 / 0 / 1 / 2 | 1 | Detail of 3D trees. The script commands also switch to 3D. |
| **2D tree textures**<br>`tree_texture` | `0x27c` i32 `tree_texture` | `TreeTextureOn`, `TreeTextureOff` | 2 = on, 0 = off | 0 | Texture-mapped 2D trees (maps chosen in the 2D tree texture dialog). |
| **Tree density (per zone)**<br>`tree_density` | `0x220` i32 `tree1_density`<br>`0x224` i32 `tree2_density`<br>`0x228` i32 `tree3_density`<br>`0x22c` i32 `tree4_density` | `Tree1Density`, `Tree2Density`, `Tree3Density`, `Tree4Density`, `TreeDensity`, `MeanTreeDensity` | int, not clamped (0 = none) | 50, 50, 50, 50 | Trees per zone; the per-cell chance saturates at 256, and with Enhanced Poisson placement a zone above 256 grows about density/256 trees per cell (up to 16) (zones 1–4 are elevation bands below the tree line, 1 lowest). `TreeDensity v` and the average field rescale all four: dᵢ ← (dᵢ·v + m/2) / m with m = their mean. |
| **Tree size (per type)** (m)<br>`tree_size` | `0x230` i32 `tree1_size`<br>`0x234` i32 `tree2_size`<br>`0x238` i32 `tree3_size`<br>`0x23c` i32 `tree4_size` | `TreePalmSize`, `TreeOakSize`, `TreeCactusSize`, `TreePineSize`, `TreeSize`, `MeanTreeSize` | int | 35, 25, 20, 60 | Size of each tree type (1 palm, 2 oak, 3 cactus, 4 pine). `TreeSize v` sets all four to v; the interface average field rescales them. |
| **Tree types per zone**<br>`tree_zone_types` | `0x240` i32 `tree_zone1_types`<br>`0x244` i32 `tree_zone2_types`<br>`0x248` i32 `tree_zone3_types`<br>`0x24c` i32 `tree_zone4_types` | `Tree1PalmOn`, `Tree1PalmOff`, `…`, `Tree4PineOff`, `Tree1None`, `Tree2None`, `Tree3None`, `Tree4None`, `TreeNone`, `TreePalmAll`, `TreeOakAll`, `TreeCactusAll`, `TreePineAll` | bitmask: Palm 1, Oak 2, Cactus 4, Pine 8 | 2, 2, 2, 2 | Which tree types grow in each zone. |
| **Per-zone type lists** *[derived]*<br>`tree_zone_lists` | `0x250` u8 `tree_zone1_list_0`<br>`0x251` u8 `tree_zone1_list_1`<br>`0x252` u8 `tree_zone1_list_2`<br>`0x253` u8 `tree_zone1_list_3`<br>`0x254` u8 `tree_zone2_list_0`<br>`0x255` u8 `tree_zone2_list_1`<br>`0x256` u8 `tree_zone2_list_2`<br>`0x257` u8 `tree_zone2_list_3`<br>`0x258` u8 `tree_zone3_list_0`<br>`0x259` u8 `tree_zone3_list_1`<br>`0x25a` u8 `tree_zone3_list_2`<br>`0x25b` u8 `tree_zone3_list_3`<br>`0x25c` u8 `tree_zone4_list_0`<br>`0x25d` u8 `tree_zone4_list_1`<br>`0x25e` u8 `tree_zone4_list_2`<br>`0x25f` u8 `tree_zone4_list_3` | — | — | 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2 | 4 slots per zone filled with the type bits set in tree_zone<z>_types (e.g. mask 10 → 2, 2, 8, 8). Rebuilt whenever a zone mask changes. |
| **Mean tree density / size** *[derived]*<br>`tree_means` | `0x264` i32 `tree_density_mean`<br>`0x268` i32 `tree_size_mean` | — | — | 50, 35 | (a + b + c + d + 2) / 4 of the four densities / sizes — what the Tree screen's average fields show. |
| **Leaves (per type)**<br>`tree_leaves` | `0x270` u8 `tree1_leaves`<br>`0x271` u8 `tree2_leaves`<br>`0x272` u8 `tree3_leaves`<br>`0x273` u8 `tree4_leaves` | `TreeLeavesOn`, `TreeLeavesOff` | 0/1 | 1, 1, 1, 1 | 3D trees with or without leaves. The script commands set all four. |
| **3D branch bending (per type)**<br>`tree_bend` | `0x274` u8 `tree1_bend`<br>`0x275` u8 `tree2_bend`<br>`0x276` u8 `tree3_bend`<br>`0x277` u8 `tree4_bend` | — | 0–100 (clamped) | 50, 100, 50, 75 | How bent 3D branches are. The interface sets all four to the same value. |

## Texture and quality

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **3D surface detail**<br>`texture_mode_level` | `0x280` i32 `texture_mode`<br>`0x284` i32 `texture_level` | `TextureOff`, `AltitudeTextureOff`, `AltitudeTextureLow`, `AltitudeTextureMedium`, `AltitudeTextureHigh`, `AltitudeTextureUltra`, `ShadeTextureOff`, `ShadeTextureLow`, `ShadeTextureMedium`, `ShadeTextureHigh` | mode 0 off / 1 by altitude / 2 by shading; level 0–4 | 1, 2 | Fractal 3D surface detail. Setting a level also sets fractal_texture_size/depth and the two presets. Only the level is read by the renderer; the altitude/shade mode has no effect. Level → (preset_a, preset_b, size, depth): 0 (5, 4, 32000, 0), 1 (6, 5, 20, 4), 2 (7, 6, 15, 6), 3 (8, 7, 10, 8), 4 (8, 7, 7, 8). |
| **Surface-detail presets** *[derived]*<br>`texture_presets` | `0x288` i32 `texture_preset_a`<br>`0x28c` i32 `texture_preset_b` | — | — | 7, 6 | Set from texture_level. A is the split-count shift and B the recursion depth cap for the textured-polygon subdivider. |
| **Fractal texture size**<br>`fractal_texture_size` | `0x290` i32 `fractal_texture_size` | `FrTextureSize` | int | 15 | Scale of the 3D surface detail. Overwritten by the level presets. |
| **Fractal texture depth**<br>`fractal_texture_depth` | `0x294` i32 `fractal_texture_depth` | `FrTextureDepth` | int | 6 | Depth (amount) of the 3D surface detail. Overwritten by the level presets. |
| **Large scale roughness**<br>`texture_large_roughness` | `0x29c` i32 `texture_large_roughness` | — | int | 100 | 3D surface detail roughness at large scales. |
| **Small scale roughness**<br>`texture_small_roughness` | `0x2a0` i32 `texture_small_roughness` | — | int | 50 | 3D surface detail roughness at small scales. |
| **Horizontal deformation**<br>`horizontal_deformation` | `0x298` i32 `horizontal_deformation` | — | 0/1 | 1 | Surface detail deforms horizontally as well as vertically. |
| **Blend colors**<br>`blend` | `0x2a4` i32 `blend` | `BlendOn`, `BlendOff` | 0/1 | 1 | Blends colours for a natural, "dirty" look. |
| **Gouraud coloring**<br>`gouraud` | `0x2a8` i32 `gouraud` | `GShadeOn`, `GShadeOff` | 0/1 | 0 | Smears colours (water-colour effect). |
| **Polygon size**<br>`polygon_size` | — | `PolygonSize1`, `PolygonSize2`, `PolygonSize4`, `PolygonSize8` | 1 / 2 / 4 / 8 | 1 | Grid cells per rendered polygon (render resolution of the terrain). Not in the VP4 header (the older Vista header has it at 0xbc); reset to 1 when a landscape is reset. |

## Render options

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Back-face culling**<br>`backface_culling` | `0x328` i32 `backface_culling` | `BackFaceCullingOn`, `BackFaceCullingOff` | 0/1 | 1 | Skip polygons facing away from the camera. |
| **Render range**<br>`render_range` | `0x340` i32 `render_range` | `RenderRange` | int | 0 | Per-cell distance cull against the camera-to-cell distance d (world units): drawn if (r<1 or d<=r) and (r>-1 or -r<=d). 0 = off; r>0 draws only cells within r; r<0 draws only cells farther than -r. Cells are culled, not clipped. |
| **Render bounding box** (grid cells)<br>`bbox` | `0x32c` i32 `bbox`<br>`0x330` i32 `bbox_x0`<br>`0x334` i32 `bbox_y0`<br>`0x338` i32 `bbox_x1`<br>`0x33c` i32 `bbox_y1` | — | — | 0, 0, 0, 258, 258 | When on, only the area inside the box is rendered. Off/full grid = 0, 0, width, height. Order: x0, y0, x1, y1; two map clicks, sorted and clamped to the grid; the renderer snaps start down / end up to the polygon size. |

## Landscape grid

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Grid size** (samples)<br>`grid_size` | `0x088` i32 `width`<br>`0x08c` i32 `height` | `LandscapeSizeSmall`, `LandscapeSizeLarge`, `LandscapeSizeHuge`, `LandscapeSizeMega`, `LandscapeSizeOhMyGod`, `LandscapeSizeAuto` | 258, 514, 1026, 2050 (… 2ⁿ + 2) | 258, 258 | Columns × rows of the elevation grid. |
| **Landscape size mode**<br>`landscape_size_mode` | `0x2b0` i32 `landscape_size_mode` | — | 1 = automatic, 2 = fixed | 1 | Whether loading a landscape picks the grid size itself. Fixed mode: a file larger than the grid fails; a file smaller in either axis raises the Manual/Auto placement prompt. |
| **Sample spacing** (m)<br>`grid_spacing` | `0x0a0` f32 `grid_dx`<br>`0x0a4` f32 `grid_dy`<br>`0x0a8` f32 `grid_dz` | — | — | 30, 30, 1 | Metres between columns / rows; elevation unit. A zero in an older Vista file means 30, 30, 1. `grid_dz` is loaded and saved but not read elsewhere. |
| **Map origin** (m)<br>`origin` | `0x094` i32 `origin_x`<br>`0x098` i32 `origin_y`<br>`0x09c` i32 `origin_z` | — | — | 7680, 23040, 0 | World position of the grid (UTM for USGS-derived scenes); display only. |
| **Vertical scale**<br>`vertical_scale` | `0x2ac` f32 `vertical_scale` | `VerticalScale` | any float | 1 | Vertical exaggeration of the elevations. LoadLandscape resets it to 1.0. |
| **Name / description**<br>`name` | `0x20` char[32] `name`<br>`0x40` char[64] `description` | — | — | ,  | Landscape name (31 chars) and description (63 chars). |

## Fractal generation

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Random seed**<br>`random_seed` | `0x2b4` i32 `random_seed` | `RandomSeed`, `GenerateFractal` | int | 0 | Seed of the fractal landscape generator. `GenerateFractal n` sets the seed and generates. The text is parsed into a 32-bit float and then truncated, so 16777217 stores 16777216 and 2147483647 stores −2147483648; seeds 2²⁴ apart give the identical grid. |
| **Fractal roughness**<br>`fractal_dimension` | `0x2b8` i32 `fractal_dimension` | `FractalDimension`, `FractalRoughness` | int | 100 | Landscape roughness (height of mountains). Reset to 100 when a landscape is reset. |
| **Feature size**<br>`fractal_divisor` | `0x2bc` i32 `fractal_divisor` | `FractalDivisor`, `FeatureSize1`, `FeatureSize2`, `FeatureSize4`, `FeatureSize8`, `FractalDivisor1`, `FractalDivisor2`, `FractalDivisor4`, `FractalDivisor8` | 1, 2, 4, 8 | 1 | Scale of the features added (1 very small … 8 very large). The generator's step is `8 / divisor` in integer arithmetic, so 0 or a negative value divides by zero; the interface and script offer 1/2/4/8. Fractalize reseeds the RNG at divisor > 1 but not at 1. |
| **Island mode**<br>`island_mode` | `0x2c0` i32 `island_mode` | `IslandModeOn`, `IslandModeOff` | 0/1 | 1 | Generate the fractal landscape as an island. |

## Image and output

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Image width / height** (px)<br>`image_size` | `0x2e8` i32 `image_width`<br>`0x2ec` i32 `image_height` | `ImageSize`, `GrModeVga320x200`, `GrModeVesa640x400`, `GrModeVesa640x480`, `GrModeVesa800x600`, `GrModeVesa1024x768`, `GrModeVesa1280x1024` | script 16–8192 per side (rejected otherwise); interface 16–4096 | 800, 600 | Rendered image size. Out of memory reverts to the previous size. |
| **Image buffer side** *[derived]*<br>`image_buffer` | `0x2e0` i32 `image_buffer_w`<br>`0x2e4` i32 `image_buffer_h` | — | — | 800, 800 | max(image_width, image_height), both fields. |
| **Antialiasing**<br>`antialiasing` | `0x2d4` i32 `antialiasing` | — | 0/1 | 1 | Jaggy removal. |
| **Phong hilites**<br>`phong` | `0x2d8` i32 `phong` | — | 0/1 | 1 | Specular highlights (per-colour Phong attributes). The Image switch gates the whole specular term. A legacy-format file with no Phong field renders with specular ON, which restores the water glint. |
| **Flare effects**<br>`flare` | `0x2dc` i32 `flare` | — | 0/1 | 1 | Self-illuminating objects (per-colour flare attributes). |
| **Background image**<br>`background` | `0x344` i32 `background` | `BackgroundOn`, `BackgroundOff`, `BackgroundFile` | 0/1 | 0 | Image loaded before each render (name in the background-name section). |
| **Foreground image**<br>`foreground` | `0x348` i32 `foreground` | `ForegroundOn`, `ForegroundOff`, `ForegroundFile` | 0/1 | 0 | Image overlaid after each render (name in the foreground-name section). |
| **Targa RLE**<br>`targa_rle` | `0x354` i32 `targa_rle` | — | 0/1 | 0 | Run-length compression when saving TGA. |
| **JPEG quality**<br>`jpeg_quality` | `0x358` i32 `jpeg_quality` | — | 25–100 (clamped) | 90 | JPEG save quality. |
| **View while rendering**<br>`screen_redraw` | `0x304` i32 `screen_redraw` | `EnableScreen`, `DisableScreen`, `RedrawRate` | 1 = each polygon, 2 = periodically, 0 = on completion | 2 | How the image window updates during a render. |
| **Redraw interval** (s)<br>`redraw_rate` | — | `RedrawRate` | ≥ 1 | 5 | Seconds between redraws in periodic mode. Not saved in the V4S. |
| **Pixel dithering**<br>`pixel_dither` | `0x2cc` i32 `pixel_dither`<br>`0x2d0` i32 `pixel_dither_mode` | `PixelDither`, `PixelDitherOrdered`, `PixelDitherRandom` | amount 0–255 (0 none, 100 medium); mode 1 ordered / 2 random | 100, 2 | Rounding dither of the colour before the 8-bit store — 24-bit output included. Applied at the drawn resolution before the antialiasing reduce. The ordered/random tables are in 8-bit levels: at amount 100 that is ±5 per supersample (ordered) and −2…+1 (random). |

## Animation and script session

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Animation output type** *[ui state]*<br>`anim_type` | `0x324` i32 `anim_type` | — | 4 = PCX series, 5 = TGA, 6 = JPG, 7 = BMP, 8 = FLC, 9 = AVI, 10 = MPEG | 4 | Type of the last animation created. Set by the output buttons and by the `-t` command-line letter. |
| **Frame rate** (fps)<br>`frame_rate` | — | — | 1–200 (clamped) | 15 | Playback rate for AVI/FLC. Not saved in the V4S; AVI/FLC output is out of scope. |
| **Auto-save frames** *[ui state]*<br>`autosave` | — | `AutoSaveOn`, `AutoSaveOff` | 0/1 | 0 | Save every rendered frame (needs -o on the command line). |
| **Beep when done** *[ui state]*<br>`beep` | — | `BeepOn`, `BeepOff` | 0/1 | 0 | Beep when a render finishes. |

## VR / stereo (dropped)

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Stereo eye** *[dropped]*<br>`lens_eye` | `0x310` i32 `lens_eye` | `LensCenter`, `LensLeft`, `LensRight` | 1 center, 2 left, 3 right (others → 1 on load) | 1 | Camera for stereo pairs. |
| **VR view direction** *[dropped]*<br>`lens_direction` | `0x318` i32 `lens_direction` | `LensForward`, `LensPort`, `LensStarboard` | 5 forward, 7 this app, 8 starboard (others → 5 on load) | 5 | Camera facing for VR panoramas. |
| **Camera / image separation** (m / px) *[dropped]*<br>`vr_separation` | `0x31c` f32 `vr_camera_separation`<br>`0x314` i32 `vr_image_separation` | — | — | 10, 32 | Stereo interocular distance. |
| **Palettized display** *[dropped]*<br>`image_depth` | `0x2f8` i32 `image_depth` | — | 24 RGB / 8 palette | 24 | 8-bit display mode. |
| **Palette colors** *[dropped]*<br>`palette_colors` | `0x300` i32 `palette_colors` | — | 2–256 (clamped) | 256 | Colours used for 8-bit images. |
| **Lock palette** *[dropped]*<br>`lock_palette` | `0x2c8` i32 `lock_palette` | `LockPalette`, `UnLockPalette`, `LockUnPalette` | 0/1 | 0 | Freeze the 8-bit palette. |

## UI state

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Active map tool** *[ui state]*<br>`ui_tool` | `0x2c4` i32 `ui_tool` | — | — | 0 | Active topo-map click tool (place camera, set tree line, path edit…); 0 = none. UI state. |
| **Image window size** (px) *[ui state]*<br>`view_size` | `0x2f0` i32 `view_width`<br>`0x2f4` i32 `view_height` | — | — | 800, 600 | Client size of the image window (centres/pans the image). |

## File structure

| Parameter | V4S | Script | Range | Default | Meaning |
| --- | --- | --- | --- | --- | --- |
| **Header structure** *[file structure]*<br>`file_structure` | `0x080` i32 `compression`<br>`0x084` i32 `has_landscape`<br>`0x090` i32 `version`<br>`0x0ac` i32 `ofs_colors`<br>`0x0b0` i32 `ofs_attributes`<br>`0x0b4` i32 `ofs_objects`<br>`0x0b8` i32 `ofs_heights`<br>`0x0bc` i32 `ofs_colormap`<br>`0x0c0` i32 `ofs_shademap`<br>`0x0c4` i32 `ofs_palette`<br>`0x0c8` i32 `ofs_path`<br>`0x178` i32 `ofs_clouds`<br>`0x17c` i32 `ofs_cloud_colors`<br>`0x34c` i32 `ofs_background_name`<br>`0x350` i32 `ofs_foreground_name` | — | — | 0, None, None, None, None, None, None, None, None, None, None, None, None, None, None | Compression flags, landscape flag, version and section offsets — see formats/v4s.md. |
| **Unused** *[unused]*<br>`unused` | `0x308` i32 `unused_header_b`<br>`0x30c` i32 `unused_header_c`<br>`0x320` f32 `unused_header_a` | — | — | 1, 1, 3 | Loaded and saved, read nowhere else. |

<!-- BEGIN GENERATED port-settings: edit PORT_SETTINGS in web/scripts/gen-schema.ts, then run npm run gen -->
## Port settings

Settings the app adds that the legacy catalogue has no row for. They are saved in `.vscape` scenes only: they have no `.V4S` header field and no script command, so a `.V4S` export does not write them and an import starts from these defaults.

### Texture and quality

| Parameter | Range | Default | Meaning |
| --- | --- | --- | --- |
| **Smooth shading**<br>`smooth_shading` | 0/1 | 0 | Shades the terrain from smooth per-vertex normals (the displaced mesh's averaged facets) instead of the flat per-facet shading, at every subdivision level. Enhanced features only: the renderer ignores the flag when Enhanced is off. |

### Image and output

| Parameter | Range | Default | Meaning |
| --- | --- | --- | --- |
| **Supersampling**<br>`image_supersample` | 1 / 2 / 4 | 1 | Final-render supersampling factor: the image is rendered at width×factor by height×factor and box-downsampled back. 1 = off. |
| **Background placement** (px, px, ×, ×)<br>`background_placement` | x/y -8192…8192 px; scale 0.05…100 | 0, 0, 1, 1 | Background overlay placement [x, y, scaleX, scaleY]: x/y are the image top-left corner in output pixels (0, 0 = the render top-left), scaleX/scaleY scale the image so 1.00 spans the full output width/height. The image is sampled nearest-neighbour, never tiled. Port addition: the renderer copies the image 1:1 from the top-left; the port scales it to the image size. The letterboxed preview frames the overlay against the image size too, so preview placement matches the render. |
| **Foreground placement** (px, px, ×, ×)<br>`foreground_placement` | x/y -8192…8192 px; scale 0.05…100 | 0, 0, 1, 1 | Foreground overlay placement [x, y, scaleX, scaleY]: x/y are the image top-left corner in output pixels (0, 0 = the render top-left), scaleX/scaleY scale the image so 1.00 spans the full output width/height. The image is sampled nearest-neighbour, never tiled. Port addition: the renderer copies the image 1:1 from the top-left; the port scales it to the image size. The letterboxed preview frames the overlay against the image size too, so preview placement matches the render. |

### Enhanced realism

Settings of the Enhanced realism features (erosion, sky, lighting, materials, water, vegetation, clouds). Classic rendering ignores them, and a `.V4S` export does not write them.

| Parameter | Range | Default | Meaning |
| --- | --- | --- | --- |
| **Sun from date and time**<br>`sun_from_time` | 0/1 | 0 | When on, `sun_azimuth` and `sun_declination` are computed from the date, time, time zone and location below, and rewritten together whenever one of them changes. A sun below the horizon is clamped to declination 0. Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun. |
| **Sun date and time** (Y, M, D, h, m)<br>`sun_datetime` | year 1800…2200; local civil time | 2026, 6, 21, 12, 0 | Local date and time [year, month, day, hour, minute] of the computed sun. Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun. |
| **UTC offset** (h)<br>`utc_offset_h` | -12…14 | 0 | Time-zone offset of the local time, in hours east of UTC (fractions allowed, e.g. 5.5). Daylight saving is part of the offset. Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun. |
| **Geographic location** (deg, deg)<br>`geo_location` | latitude -90…90 (north positive); longitude -180…180 (east positive) | 40, 0 | Observer [latitude, longitude] for the computed sun. Enhanced features only: the stored sun angles are what Classic rendering and a `.V4S` export use, so they see the computed sun. |
| **Sky model**<br>`sky_model` | 0 = slot sky, 1 = physical | 0 | Which model colours the sky dome, the aerial perspective and the sun. 0 keeps the colour-slot sky; 1 uses the physically based atmosphere (Rayleigh, Mie and ozone, with multiple scattering), which also reddens the sun light near the horizon. The haze colour slot tints the aerosol (Mie) scattering. Enhanced features only: Classic rendering, and Enhanced with the physical-sky feature off, always use the slot sky. |
| **Atmosphere** (scale, density, g, scale, albedo)<br>`atmosphere` | Rayleigh 0…10; aerosol 0…50; Mie g -0.99…0.99; ozone 0…10; albedo 0…1 | 1, 1, 0.8, 1, 0.3 | Physical sky atmosphere [Rayleigh scale, aerosol (Mie) density, Mie anisotropy g, ozone scale, ground albedo]. 1, 1, 0.8, 1, 0.3 is a clear Earth sky; raise the aerosol density for haze, lower the Rayleigh scale for a paler sky. Enhanced features only: used when the sky model is physical. |
| **Exposure (EV)** (EV)<br>`exposure_ev` | -6…+6 | 0 | Exposure offset of the HDR pipeline, in stops: the linear frame is scaled by 2^EV before the tone curve. It adds to the Exposure / Auto exposure gain, which still applies; 0 leaves the picture as lit. Enhanced features only: read by the HDR resolve pass; Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it. |
| **Tone curve**<br>`tone_curve` | 0 = knee / 1 = AgX / 2 = ACES | 1 | The HDR pipeline's tone curve, applied to linear light after the exposure: 0 the soft highlight knee (linear up to 0.92, white at 2.0), 1 AgX (a filmic curve that desaturates bright highlights toward white), 2 ACES (the Hill fit of the ACES film look, more contrast and saturation). Enhanced features only: read by the HDR resolve pass; Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it. |
| **Bloom** (fraction, linear level, spread)<br>`bloom` | intensity 0…1; threshold 0…16; radius 0…8 | 0.04, 0, 1 | HDR bloom [intensity, threshold, radius]: intensity is the fraction of the blurred light mixed into the picture (0 turns bloom off; 0.04 is a subtle lens glow); threshold is the exposed linear level below which light does not bloom (0 lets all light bloom, which keeps the total brightness unchanged); radius weights the wide halo against the tight glow (0 tight, 1 balanced, larger wider). Colour slots with a flare intensity glow into the bloom while Flare effects is on. Enhanced features only: read by the HDR resolve pass; replaces the per-slot flare pass there. Classic rendering and the tone-mapped fallback (no half-float render targets) ignore it. |
| **Progressive passes** (passes)<br>`progressive_samples` | 1…256 | 1 | Progressive final render: each tile is drawn this many times with a different sub-pixel offset, lens point (Depth of field) and point on the sun disc (soft shadow edges), and the passes are averaged in linear light. 1 is the ordinary render; 8–16 smooths edges, 32 or more is needed for a strong depth of field. The render takes about this many times as long. Enhanced features only: needs the HDR pipeline (half-float render targets); Classic rendering, the preview and the tone-mapped fallback ignore it. The device quality tier caps the count (16 low, 64 mid, 256 high). Complements Supersampling: the passes jitter within each supersampled pixel. |
| **Depth of field** (m, m)<br>`dof` | aperture 0…1000 m; focus distance ≥ 1 m | 0, 1000 | Thin-lens depth of field [aperture, focus distance]: aperture is the lens diameter in metres (0 is a pinhole, everything sharp; a few metres blur the foreground of a landscape, tens of metres give a miniature look); focus distance is how far along the view axis the plane in focus lies. Enhanced features only: applied by the progressive passes, so it needs Progressive passes above 1 (the blur is the average of the passes). Classic rendering and the preview ignore it. |
| **Surface smoothness**<br>`surface_smoothness` | 0…1 each | 1, 0.5, 0.5 | Smooth terrain surface [smoothness, peak sharpness, steep-face damping]: smoothness blends the linear sub-cell surface (0) with a monotone bicubic through the grid heights (1); peak sharpness rounds peaks and ridges (0) or keeps a sharp crest at the grid sample (1); steep-face damping scales down the subdivision z kicks on faces steeper than 30° (full at 55°). Enhanced features only: the renderer ignores the setting when Enhanced is off. Every grid height is kept exactly and the surface never rises above or dips below the corners of its cell. Smooth shading is implied while the surface is on. |
| **Water clarity** (m)<br>`water_clarity` | 0.5…100 | 8 | How deep you can see into the sea: the Beer–Lambert absorption is scaled so that light going down and back up through this depth keeps 1/e of its strength (averaged over red, green and blue). The water colour slot sets the tint: channels it is dark in are absorbed faster, and the beach colour shows through as the bottom in the shallows. The depth comes from the terrain below the sea level; lakes made by the water tools have no recorded depth and use the water colour. Enhanced features only: used by the water-shading feature; Classic rendering and a `.V4S` export ignore it. |
| **Water foam**<br>`water_foam` | 0…1 | 0.5 | Amount of white foam along the shoreline, where the water is less than about 2 m deep. With FFT waves the foam gathers on the wave crests. 0 turns the foam off. Enhanced features only: used by the water-shading feature; Classic rendering and a `.V4S` export ignore it. |
| **Wave spectrum** (×, ×, m/s, km)<br>`wave_spectrum` | amplitude 0…10; choppiness 0…3; wind 0.5…40 m/s; fetch 1…1000 km | 1, 1, 8, 50 | FFT ocean waves [amplitude, choppiness, wind speed, fetch]: a JONSWAP wind-sea spectrum for the wind speed and the distance it has blown over open water (fetch), scaled by the amplitude. Choppiness sharpens the crests (0 = rounded swell). The waves come from the Wave direction like the classic waves, animate with the wave phase, and tile every 256 m. The Waves switch turns them off with the classic waves. Enhanced features only: used by the FFT-waves feature; Classic rendering and a `.V4S` export ignore it. The random phases come from the random seed. |
| **Tree ecology** (×, deg, ×)<br>`tree_ecology` | moisture weight 0…1; max slope 1…90 deg; aspect bias -1…1 | 0.6, 40, 0.2 | Ecological tree placement [moisture weight, max slope, aspect bias]: each forest cell keeps its tree with a probability scaled by how suitable the ground is. Moisture weight thins trees on dry ground (ridges, convex slopes) using the terrain analysis wetness, 0 ignores it; trees thin out on slopes steeper than half the max slope and vanish at it (90 turns the slope term off); a positive aspect bias favours north-facing slopes (thins the south-facing ones), a negative one the reverse. Trees also thin toward the top of the forest band. The density settings still set the overall number of trees, scaled by the mean suitability. Enhanced features only: used by ecological placement, which needs Poisson tree placement; Classic placement and a `.V4S` export ignore it. Placement is deterministic for a given random seed. |
| **Wind** (m/s, deg, ×)<br>`wind` | speed 0…40 m/s; direction 0…360 deg; gust 0…1 | 4, 45, 0.3 | Wind that sways the trees [speed, direction, gust]: the crown bends downwind with the square of the height up the tree and oscillates with a per-tree phase; gust adds slow gusts that travel across the landscape. Direction is where the wind blows toward, counter-clockwise from north like the sun azimuth. 0 speed keeps the trees still. Still renders show the trees at time 0; animation frames advance the time by one frame each. Enhanced features only: used by the tree-wind feature; Classic rendering and a `.V4S` export ignore it. |
| **Shadow softness** (×)<br>`shadow_softness` | 0…8 | 1 | Width of the soft edge (penumbra) of the sun shadows, as a multiple of the real sun disc (0.27° radius). A shadow sharpens where the caster is close to the ground and widens further away from it. 0 gives hard-edged shadows; the far-field shadow past the shadow maps is softened by the same amount. Enhanced features only: used by the cascaded-shadows feature; Classic rendering and a `.V4S` export ignore it. |
| **Material rules** (°, elevation, °, ×, 1/m, index, index, m, °, ×, ×, ×, slot)<br>`material_rules` | cliff blend 0…45°; snow blend ≥ 0; snow max slope 0…90°; sediment 0…1; concavity > 0; wetness 0…30; deposition > 0; sediment max slope 0…90°; wet darkening 0…1; height blend 0…1; normal strength 0…4; sediment slot 0…255 | 4, 15, 90, 0.6, 0.004, 10, 16, 0.5, 25, 0.25, 0.2, 0.6, 38 | Material splatting rules, 13 numbers: [cliff blend, snow blend, snow max slope, sediment amount, sediment concavity, wetness low, wetness high, deposition full, sediment max slope, wet darkening, height blend, normal strength, sediment slot]. The terrain blends up to four colour slots instead of picking one: the zone band, the cliff slot (fading in over ±cliff blend degrees around the cliff angle), the snow band (over ±snow blend around the snow line, fading out on slopes steeper than snow max slope; 90 keeps snow on any slope) and the sediment slot, which collects in concave ground (mean curvature reaching the concavity value), wet ground (wetness index from wetness low to wetness high) and erosion deposits (deposition full metres), fading out on slopes steeper than sediment max slope. Wet ground darkens by up to wet darkening. Height blend sharpens the boundaries with the textures' relief (0 = smooth linear blend); normal strength scales the textures' relief normals (0 = flat). With both blends at 0 and sediment 0 the layers reproduce the Classic slot choice. Enhanced features only: used by the material-splatting feature; Classic rendering and a `.V4S` export ignore it. Sediment, wetness and deposition need the terrain analysis (computed automatically while the feature is on). |
| **Cloud thickness** (m)<br>`cloud_thickness` | 0…10000 | 1500 | Depth of the volumetric cloud layer above the Cloud altitude, in metres. The clouds are ray-marched through this slab: the cloud pattern (with Cloud coverage and Cloud edge sharpness, exactly as the flat layer uses them) says where clouds are, a tiling 3D noise shapes them, and they are lit by the sun (with forward scattering and self-shadowing) and the sky. Thicker cover grows taller. The clouds also cast soft shadows on the terrain. 0 draws the flat cloud layer instead. Enhanced features only: used by the volumetric-clouds feature; Classic rendering and a `.V4S` export ignore it and draw the flat layer. |
| **Cloud density** (×)<br>`cloud_density` | 0.05…10 | 1 | Optical density of the volumetric clouds: scales the extinction (1 = 0.02 per metre in a cloud core, a fair-weather cumulus). Lower values give wispy, translucent clouds and paler shadows; higher values dense, dark-bottomed clouds. Enhanced features only: used by the volumetric-clouds feature; Classic rendering and a `.V4S` export ignore it. |
<!-- END GENERATED port-settings -->

## Colours

The colour table has 256 slots. These are the named slots and their script setters; each slot also carries the five attribute bytes (Phong intensity, Phong sharpness, flare intensity, flare radius, roughness).

| Slot | Name | Script | Default RGB | Default attributes |
| --- | --- | --- | --- | --- |
| `0x19` | sky_haze | `SetColorSkyHaze` | 152, 152, 152 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x1a` | haze | `SetColorHaze` | 152, 152, 152 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x20` | horizon | `SetColorHorizon` | 48, 112, 16 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x21` | sky | `SetColorSky` | 64, 128, 192 | phong_intensity 100, phong_sharpness 10, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x22` | tree1_palm | `SetColorTree1`, `SetColorPalm` | 32, 96, 16 | phong_intensity 75, phong_sharpness 10, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x23` | tree2_oak | `SetColorTree2`, `SetColorOak` | 88, 96, 32 | phong_intensity 75, phong_sharpness 10, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x24` | tree3_cactus | `SetColorTree3`, `SetColorCactus` | 64, 96, 48 | phong_intensity 75, phong_sharpness 10, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x25` | tree4_pine | `SetColorTree4`, `SetColorPine` | 80, 96, 64 | phong_intensity 75, phong_sharpness 10, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x26` | bare1 | `SetColorBare1` | 80, 64, 32 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x27` | bare2 | `SetColorBare2` | 112, 88, 64 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x28` | bare3 | `SetColorBare3` | 144, 124, 96 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x29` | bare4 | `SetColorBare4` | 160, 144, 112 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2a` | snow1 | `SetColorSnow1` | 176, 176, 176 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2b` | snow2 | `SetColorSnow2` | 176, 176, 176 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2c` | snow3 | `SetColorSnow3` | 176, 176, 176 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2d` | snow4 | `SetColorSnow4` | 176, 176, 176 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2e` | cliff1 | `SetColorCliff1` | 128, 112, 96 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x2f` | cliff2 | `SetColorCliff2` | 134, 123, 112 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x30` | cliff3 | `SetColorCliff3` | 139, 134, 128 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x31` | cliff4 | `SetColorCliff4` | 144, 144, 144 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x32` | beach | `SetColorBeach` | 176, 160, 128 | phong_intensity 100, phong_sharpness 100, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x33` | water1 | `SetColorWater1` | 32, 64, 80 | phong_intensity 175, phong_sharpness 100, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x34` | water2 | `SetColorWater2` | 64, 96, 112 | phong_intensity 175, phong_sharpness 100, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x35` | water3 | `SetColorWater3` | 112, 144, 160 | phong_intensity 75, phong_sharpness 75, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x36` | water4 | `SetColorWater4` | 160, 176, 192 | phong_intensity 0, phong_sharpness 0, flare_intensity 80, flare_radius 5, roughness 100 |
| `0x37` | water5 | `SetColorWater5` | 208, 208, 208 | phong_intensity 0, phong_sharpness 0, flare_intensity 80, flare_radius 10, roughness 100 |
| `0x38` | under_tree1 | `SetColorUnderTree1` | 48, 112, 16 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x39` | under_tree2 | `SetColorUnderTree2` | 80, 112, 64 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x3a` | under_tree3 | `SetColorUnderTree3` | 64, 112, 64 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x3b` | under_tree4 | `SetColorUnderTree4` | 112, 120, 32 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x40` | bark1_palm | `SetColorBark1`, `SetColorPalmBark` | 80, 64, 48 | phong_intensity 75, phong_sharpness 5, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x41` | bark2_oak | `SetColorBark2`, `SetColorOakBark` | 80, 64, 48 | phong_intensity 75, phong_sharpness 5, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x42` | bark3_cactus | `SetColorBark3`, `SetColorCactusBark` | 80, 64, 48 | phong_intensity 75, phong_sharpness 5, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x43` | bark4_pine | `SetColorBark4`, `SetColorPineBark` | 80, 64, 48 | phong_intensity 75, phong_sharpness 5, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x44` | house1 | `SetColorHouse1` | 128, 128, 128 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x45` | house2 | `SetColorHouse2` | 128, 128, 128 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x46` | house3 | `SetColorHouse3` | 128, 128, 128 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x47` | house4 | `SetColorHouse4` | 128, 128, 128 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x48` | under_house1 | `SetColorUnderHouse1` | 48, 48, 48 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x49` | under_house2 | `SetColorUnderHouse2` | 48, 48, 48 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x4a` | under_house3 | `SetColorUnderHouse3` | 48, 48, 48 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x4b` | under_house4 | `SetColorUnderHouse4` | 48, 48, 48 | phong_intensity 75, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x4c` | clouds | `SetColorCloud` | 208, 208, 208 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x4d` | sun | — | 255, 255, 255 | phong_intensity 0, phong_sharpness 0, flare_intensity 80, flare_radius 10, roughness 100 |
| `0x4e` | ambient | — | 255, 255, 255 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x4f` | moon | — | 128, 128, 128 | phong_intensity 0, phong_sharpness 0, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x58` | road1 | `SetColorRoad`, `SetColorRoad1` | 48, 48, 48 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x59` | road2 | `SetColorRoad2` | 48, 48, 48 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x5a` | road3 | `SetColorRoad3` | 48, 48, 48 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |
| `0x5b` | road4 | `SetColorRoad4` | 48, 48, 48 | phong_intensity 50, phong_sharpness 20, flare_intensity 0, flare_radius 0, roughness 100 |

## Script commands without a parameter

These commands are actions, session controls or accepted no-ops rather than scene setters.

| Command | Meaning |
| --- | --- |
| `Rem` | comment |
| `;` | comment |
| `Render` | render |
| `RewriteImage` | render via the rewrite-image path |
| `Exit` | quit |
| `Stop` | stop the script |
| `Pause` | ask Continue/Stop |
| `Spawn` | run a program |
| `SetPriorityLow` | process priority |
| `SetPriorityNormal` | process priority |
| `LoadLandscape` | load a scene (all parameters) |
| `LoadDEM` | alias of LoadLandscape |
| `LoadBinaryDEM` | import raw elevations |
| `LoadScheme` | load an old Vista colour map |
| `LoadCMap` | alias |
| `NewPalette` | rebuild the 8-bit palette |
| `Fractalize` | add fractal detail |
| `Stretch` | stretch |
| `Smooth` | smooth |
| `Erode` | erode n times |
| `Enlarge` | enlarge a section |
| `SetAltitude` | set one cell's height |
| `MakeRiver` | carve a river |
| `MakeLake` | fill a lake |
| `CloudLoad` | load a .CLD pattern |
| `CloudRandom` | generate a random cloud pattern |
| `CloudNumber` | generate the cloud pattern for a seed |
| `SaveTarga24` | save image |
| `SaveTarga` | save image |
| `SaveBMP24` | save image |
| `SaveBMP` | save image |
| `SaveJPG24` | save image |
| `SaveJPG` | save image |
| `SavePCX` | save 8-bit image |
| `LoadTarga24` | load image |
| `LoadTarga` | load image |
| `LoadBMP24` | load image |
| `LoadBMP` | load image |
| `LoadJPG24` | load image |
| `LoadJPG` | load image |
| `LoadPCX` | not implemented |
| `LoadStereoRedBlue` | stereo (dropped) |
| `LoadStereoPair` | stereo (dropped) |
| `LoadStereoGraphics` | no-op |
| `LoadStereoCyber` | no-op |
| `PictureFile` | no-op |
| `Enable8bit` | no-op |
| `Disable8bit` | no-op |
| `Enable24bit` | no-op |
| `Disable24bit` | no-op |
| `SunPosition` | not implemented |
| `SunSpeed` | not implemented |
| `MoonPosition` | not implemented |
| `MoonSpeed` | not implemented |
