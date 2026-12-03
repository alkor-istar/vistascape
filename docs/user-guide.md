# User guide

VistaScape is a browser-based landscape renderer. You build a scene from a
generated or imported elevation grid, shape the terrain and its colouring, set
the camera, light and sky, then preview and render a still image or an
animation. Everything runs in the page: there is no account, upload or server.

The interface follows a desktop-window layout: a topo map on the left, the 3D
view and the active screen on the right. The menu bar contains the file, image,
quality, window and help commands.

## First run

1. The app opens the bundled startup scene (a generated fractal landscape,
   shipped as `public/scenes/startup.vscape`); **File ▸ New Landscape** resets
   to it. If the current scene has unsaved edits, the app asks first.
2. The **Topo** panel shows the elevation grid from above, with the camera
   marker and the view wedge. The **3D view** shows the current camera.
3. The screen panel is one scrolling page per group. The groups are **Terrain**
   (Creation, Manipulation, Shading, Water), **Landscape** (Tree, Texture,
   Light, Sky, Objects) and **Render** (Camera, Image, Path, Animation); the
   screens inside a group are stacked as collapsible sections.
4. Press **Render** (bottom of the topo panel or the Render screen) to produce
   a full-size image. The result opens in the image window, where it can be
   saved.

The status bar reports the kernel version and the last action. Long jobs show a
progress bar and can be stopped with **Escape**.

## Files

| Command                        | What it does                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| File ▸ New Landscape           | Replace the scene with the bundled startup scene (a generated landscape).                                       |
| File ▸ Open Landscape…         | Open a native `.vscape` scene, a legacy `.V4S` landscape or `.SCM` colour scheme, or a legacy `.DEM` landscape. |
| File ▸ Open Region…            | Pick several legacy `.DEM` tiles at once and assemble them into one landscape (overlapping edges are merged).   |
| File ▸ Save Landscape…         | Save the native `.vscape` scene archive. This is lossless; use it for work in progress.                         |
| File ▸ Save Elevations Only…   | Write the grid and header without colours, maps, clouds, textures or path.                                      |
| File ▸ Load/Save Color Scheme… | Read or write a legacy `.SCM` colour and attribute table.                                                       |
| File ▸ Run Script…             | Run a legacy `.SCR` command script.                                                                             |
| File ▸ Settings…               | Enable experimental and enhanced feature switches.                                                              |
| File ▸ Exit                    | Close the session and return to the gallery.                                                                    |

### Settings

**File ▸ Settings…** holds two app-level switches. They are preferences, not
scene data: they are stored in the browser, apply to every landscape and are
not saved in a scene file or recorded in undo history.

- **Experimental** reveals unfinished options that may be slow or use a lot of
  memory. Today it adds the **OhMyGod 4098²** landscape size on the Creation
  screen; with the switch off, that tier is hidden.
- **Enhanced** unlocks the Enhanced feature set (tone mapping, continuous LOD,
  shadows and more). The **Smooth shading** toggle at the top of the Shading
  screen's 3D surface detail group appears only while this is on.

The legacy formats are read and written for interoperability. See
[compatibility.md](compatibility.md) and the format specifications under
[`docs/formats/`](formats/).

### Imports

**File ▸ Import** adds height data from sources other than a scene file:

- **ESRI / ArcInfo ASCII grid** (`.asc`)
- **USGS ASCII DEM** (`.dem`, `.txt`)
- **16-bit PNG heightmap** (`.png`)
- **GeoTIFF** (`.tif`, `.tiff`)
- **Binary Elevation Data…** (raw little- or big-endian `int16` with a
  width, height, header-skip and spacing dialog)

An imported raster becomes its own landscape at its natural sample count.
When the current scene is in fixed-size mode and the raster is smaller, the
app asks whether to place it manually (pick the position on the topo map) or
automatically; a larger raster is rejected rather than resampled.

### Exports

**File ▸ Export** writes:

- **VistaScape Scene (.V4S)** — a legacy landscape container.
- **Elevations as ASCII Z**, **GRD** (Surfer 6 ASCII grid) or **DXF**.
- **Ground Colors as TGA** — the colour map as a 24-bit image.

**Image ▸ Save** writes the rendered image as PNG, JPEG, BMP or Targa. PNG and
JPEG are the usual choices; BMP and Targa are uncompressed interchange formats.
Targa honors the scene's run-length setting, which is toggled by Shift-clicking
Save Targa.

## The topo map

The topo panel is always visible. It shows the elevation grid from above with:

- the camera position (square marker) and its view direction / field of view
  (wedge);
- the target (cross);
- the current path, if one exists.

Use the zoom **+ / = / −** buttons to zoom in, reset and zoom out, the scroll
bars to pan, **C** to centre on the camera and **T** to centre on the target.
The **BB** button sets a render bounding box. **Render** produces a full image.

Many screens are edited directly on the map: placing the camera and target,
painting colour or water, planting trees and houses, and editing path nodes.
The map's **M** button arms the Move tool: click a marker to select it, then
drag it to a new spot.

## View screens

### Camera

Sets the camera position, the target it looks at, the height above ground used
when placing the camera on the map, bank, heading, pitch and focal length. The
heading and pitch are derived from the camera-to-target direction whenever
either endpoint moves; they can also be typed directly. The X/Y/Z lock buttons
keep a coordinate fixed while the other endpoint moves.

**Focal length** is expressed as the stored lens factor F = focal_mm / 16 =
1 / tan(FOV / 2). The screen also offers wide-angle and zoom presets.

### Light

Sets the sun azimuth and declination, brightness, contrast, exaggeration,
shadows and lighting irregularity. The sun position is derived from azimuth,
declination and the fixed sun distance.

### Sky

Controls the sky, horizon, haze, clouds, sun, moon and stars. Cloud coverage,
edge sharpness, altitude, edge brightness and feature size are edited here.
The seed field sets the 32-bit seed used by Generate (123456 is the renderer's
startup value) and Randomize picks a new one; the fractal detail slider sets
the cloud subdivision depth (0 is off, 6 is the original CloudTextureOn depth).
The cloud pattern can be generated, loaded from a `.CLD`, or imported from an
ordinary image (PNG, JPEG, WebP, BMP, TGA or PCX); an imported picture is
converted to a 256 × 256 density map by luminance, with transparency read as
clear sky.

### Image

Sets the output width and height, the palette depth, antialiasing, Phong
highlights, flare, dithering and the screen-redraw policy. Background and
foreground overlay images can be loaded here. Image size and render options
also affect the final render, not just the preview.

Each overlay takes its image from a file of your own (**Select…**) or from the
bundled library (**Bundled…**), which opens the same gallery the texture
pickers use: the library's folders as tabs, their images as thumbnails, opening
on the background or foreground folder. Loading either switches the overlay on.

Each overlay row also has **X**, **Y**, **Scale X** and **Scale Y** fields. X
and Y move the image's top-left corner in output pixels of the image size (0, 0
is the render's top-left corner); Scale X and Scale Y size the image relative
to the image size, where 1.00 spans its full width or height. The live preview
is letterboxed to the image size's aspect ratio and places the overlay against
the image-size frame too, so the placement in the preview is exactly the
final render's placement, at any window size or preview resolution. The
default 0, 0, 1.00, 1.00 fits the image to the entire output. The image is
sampled pixel-exact (nearest-neighbour), never tiled: pixels outside the
placed image keep what the scene drew.

## Landscape screens

### Shading

The **3D surface detail** group comes first: the subdivision level
(off/low/medium/high/ultra, which also drives the subdivision size and depth),
the two roughness gains and horizontal deformation. With **Enhanced** enabled,
it also shows **Smooth shading**: the terrain shades from the smooth heightfield
normal instead of the flat facets, so the coarse 30 m surface stops banding
while the detail mesh keeps its geometry.

Below it, the tree and snow lines, the boundary roughness, the valley effect,
the cliffs and their strata (with the stacking direction) and the ground and
cliff colour editors. The tree and snow lines are noisy bands; boundary
roughness jitters each cell's effective elevation.

### Water

Enables waves and sets their length, speed, amplitude, phase and source
direction. Sea level and the water/beach painting tools live with the terrain
and placement screens. Waves animate with each rendered frame; the live phase
is read at save time.

### Tree

Sets the four tree types' density and size, the per-zone type masks and lists,
tree detail, 2D/3D mode and leaf/bend options. Trees are placed procedurally
from the density fields and the terrain/colour zones; individual trees and
houses can also be placed on the map.

### Texture

Controls colour blending and Gouraud shading, and opens the texture-map pickers
for ground, water, tree, house and sky/sun/moon maps. Each ground and water
texture has a **Deformation** value (the UV jitter amplitude).

Each slot takes its map from the bundled library or from your own image file.
**Bundled…** opens the gallery: the library's folders as tabs (Ground, Water,
Tree, Sky, House and the background/foreground overlay art) and their maps as
thumbnails. It opens on the folder the picker belongs to, and any bundled map
can go into any slot — choosing one closes the gallery and leaves the picker
open with the slot's new name. A `.V4S` scene may also embed its textures, and
**Clear** drops a slot's map so the surface draws its plain colour.

## Edit screens

### Creation

Generates or regenerates the landscape from the fractal settings. Generation
uses the current terrain parameters. The landscape-size presets also live here,
and resizing changes the cell spacing as well as the dimensions. The 3D surface
detail group is on the Shading screen.

### Manipulation

Applies terrain edits: local raise/lower, smooth, flatten, set an exact
altitude, the whole-grid operations (roughen, stretch, erode, enlarge) and the
vertical-scale field. The document keeps an ordered edit log,
so every operation is undoable and reopening a `.vscape` replays it.

### Placement

Plants and removes houses and trees and paints water, beach, road and ground
colours cell by cell. Placement writes colour-map slots; it does not add
separate geometry records. **Erase all** clears user objects but keeps water
and beach paints, matching the legacy behaviour.

## Animation

### Path

Defines the camera path as control nodes on the topo map. Choose a vehicle
preset (glider, jet, cruise missile, helicopter, dune buggy, motorcycle or
custom), a closed or open loop, and the speed in centimetres per frame. Nodes
can carry a target and a roll. The altitude strip shows the path's height
profile; the frame slider scrubs along it.

**Export path** writes a legacy frame-list `.SCR`. **Import path** reads one
back; because the file stores expanded frames rather than the spline, the
import creates one node per frame and reports every approximation (default
spline, estimated speed, dropped targets/rolls).

### Animation

Renders the path to a numbered image series or a video. Pick the frame rate,
then choose PNG, JPEG, BMP or Targa frames, or WebM/MP4 video. The frame count
comes from the path (or from the frame lines of a script). A progress dialog
shows the current frame and can cancel the run.

## Quality presets

**Quality ▸ Low / Medium / High / Ultra / User** applies a named quality
preset. The presets set the texture detail level, cloud texture and tree
detail together; **User** leaves the current settings. Scripts can set the same
values command by command.

## Scripts

A `.SCR` script is a text file whose first line is `Vista Script File`. Each
later line is either a command or a frame line of six comma-separated numbers
(X, Y, Z, Bank, Heading, Pitch). Commands are case-insensitive and take
whitespace-separated arguments; paths cannot contain spaces. `Rem` and lines
starting with `;` are comments. See [formats/scr.md](formats/scr.md) for the
syntax and the command groups.

## Keyboard shortcuts

**Global**

| Shortcut                   | Action                                       |
| -------------------------- | -------------------------------------------- |
| `Escape`                   | Stop the running generation or final render. |
| `Ctrl+Z` / `Cmd+Z`         | Undo the last scene edit.                    |
| `Ctrl+Shift+Z` or `Ctrl+Y` | Redo.                                        |
| `Alt+X`                    | Exit the session.                            |

**Local**

| Shortcut                | Where         | Action                                            |
| ----------------------- | ------------- | ------------------------------------------------- |
| `W` `A` `S` `D` `Q` `E` | 3D view       | Fly the camera; hold `Shift` to go faster.        |
| Arrow keys              | Number field  | Step the value; `Shift` ×10, `Alt` ×0.1.          |
| `Enter`                 | Number field  | Commit and leave the field.                       |
| `Escape`                | Number field  | Revert the draft.                                 |
| `Escape`                | Dialog / menu | Close, or cancel a running render.                |
| Right-click / `Escape`  | Topo map      | Finish node placement or end the active map tool. |
| `Shift`+click           | Save Targa    | Ask whether to use run-length compression.        |

Over a number field, the mouse wheel steps the value while the pointer is over
it (`Shift` ×10, `Alt` ×0.1). The field's ▲/▼ buttons do the same, and both
honour the field's step and range.

Help ▸ Keyboard Shortcuts shows the same list, generated from the app's
shortcut registry.

## Autosave and recovery

The app periodically stores the working session and offers to restore it on
the next visit. The restore prompt can be turned off and re-enabled. Unsaved
changes are also guarded when closing or navigating away. Autosave is a
convenience, not a substitute for **Save Landscape…**: only the `.vscape`
archive is a durable, portable copy of the scene.

## Troubleshooting

- **The render is black or empty.** Check the camera position and target, the
  image size, and that the terrain grid is not entirely below sea level.
- **A legacy file will not open.** The reader accepts only the documented
  legacy magics. A USGS DEM is not a legacy landscape file; use
  File ▸ Import ▸ USGS ASCII DEM instead.
- **A `.CLD` file looks wrong.** A legacy `.CLD` is a raw 64 KiB density
  bitmap, not an image. Loaded as an image (Import image…) a PCX `.CLD`
  sample is decoded as the picture it is; loaded with Load `.CLD…` it is read
  as the raw bytes the legacy loader would use.
- **Textures are missing.** A `.V4S` can store texture names without pixels.
  The scene then falls back to the bundled library, and a missing name is
  reported in the texture picker.
- **Help has no offline manual.** Help ▸ Hints, Help ▸ Keyboard Shortcuts and
  the About dialogs are the in-app reference; this guide and the other files
  under `docs/` cover the rest.
