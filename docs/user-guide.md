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
| File ▸ Settings…               | Enable experimental and enhanced feature switches, and choose the online elevation tile source.                 |
| File ▸ Exit                    | Close the session and return to the gallery.                                                                    |

### Settings

**File ▸ Settings…** holds app-level switches. They are preferences, not
scene data: they are stored in the browser, apply to every landscape and are
not saved in a scene file or recorded in undo history.

- **Experimental** reveals unfinished options that may be slow or use a lot of
  memory. Today it adds the **OhMyGod 4098²** landscape size on the Creation
  screen; with the switch off, that tier is hidden.
- **Online elevation tiles** is on by default with the public AWS Terrain
  Tiles source; see [Imports](#imports). Switch it off to block all
  downloads, or type another Terrarium tile URL template (**Use AWS Terrain
  Tiles** restores the default).
- **Layout** chooses the interface shape: **Auto** (detected from the pointer
  and the window size), **Desktop**, **Tablet** or **Phone**. Tablet and phone
  use larger touch controls. Pick one to try the touch layout with a mouse or
  to force the desktop layout on a tablet.
- **Graphics quality** (Auto, Low, Mid, High) sets how much the preview and
  shadows spend. Auto picks from your device; Low saves memory and battery on
  phones and tablets. The tier is shown next to the frame rate in the preview
  overlay, which reads `idle` when nothing is being redrawn. A choice above
  what the graphics context supports is lowered to it. The tier never changes
  a saved scene. If the graphics context is lost twice within five minutes the
  tier is lowered for the rest of the session.
- **Enhanced** unlocks the Enhanced feature set (tone mapping, continuous LOD,
  shadows and more). The **Smooth shading** toggle at the top of the Shading
  screen's 3D surface detail group appears only while this is on.
- **Offline and storage** has **Download all textures for offline** (about
  12 MB; on by default in an installed app unless the browser asks to save
  data) and shows how much browser storage is used. **Keep my data on this
  device** asks the browser not to clear the autosave and textures when space
  runs low.

The legacy formats are read and written for interoperability. See
[compatibility.md](compatibility.md) and the format specifications under
[`docs/formats/`](formats/).

### Imports

**File ▸ Import** adds height data from sources other than a scene file:

- **ESRI / ArcInfo ASCII grid** (`.asc`)
- **USGS ASCII DEM** (`.dem`, `.txt`)
- **16-bit PNG heightmap** (`.png`)
- **GeoTIFF** (`.tif`, `.tiff`)
- **SRTM Tile** (`.hgt`) and **Terrarium Tile** (8-bit RGB `.png`)
- **Online Elevation Tiles…** (downloads real terrain, see below)
- **Binary Elevation Data…** (raw little- or big-endian `int16` with a
  width, height, header-skip and spacing dialog)

An imported raster becomes its own landscape at its natural sample count.
When the current scene is in fixed-size mode and the raster is smaller, the
app asks whether to place it manually (pick the position on the topo map) or
automatically; a larger raster is rejected rather than resampled.

#### Real-world elevation data and location

GeoTIFFs (strips or tiles; 16/32-bit integer or float; LZW, Deflate, PackBits;
all predictors), SRTM `.hgt` tiles and Terrarium tiles carry a location. When
the file is georeferenced (geographic degrees or a UTM zone), an **Import
elevation data** step shows where it is (latitude/longitude and coordinate
system), its extent, sample and cell size, the elevation range and the grid
it becomes; **Import** replaces the scene, **Cancel** leaves it alone.
Rasters in other coordinate systems import without a location and say so in
the status bar.

Degree-based data is converted to metres at the centre latitude, so cells are
slightly wider than tall away from the equator. Float elevations are stored as
whole metres.

The location is saved in `.vscape` as `geo` and shown in the status bar
(latitude/longitude of the scene centre, or of the topo-map cursor while it is
over the map), with a north arrow on the topo map. It is not part of the
legacy formats: `.V4S` export drops it (the grid and spacing still export).

**File ▸ Open Region…** also takes several SRTM tiles that share a spacing, or
a block of Terrarium tiles named `z_x_y.png`; the region's location is the
centre of the block.

**Online Elevation Tiles…** builds a landscape from real terrain around a
point of the Earth. Paste a latitude and longitude (`46.5577, 7.9814`,
`46.5577N 7.9814E` or `33.87 S, 151.21 E`), pick a size (257 to 2049 samples a
side; 4097 with **Experimental** on) and a spacing in metres. The dialog shows
the area, the zoom level the tiles come from and how many tiles it will
download (at most 256).

- The zoom is the coarsest whose pixels are no larger than the spacing (up to
  zoom 15). An area too large for the download limit uses a coarser zoom, and
  the import says the grid was interpolated.
- The tiles are resampled onto a square, north-up metric grid centred on the
  point, so the status bar and topo map read back the coordinates you typed.
  Areas that cross the 180° meridian work. The tiles stop at ±85° latitude.
- Outside a few countries the source data is about 30 m (SRTM). A finer
  spacing gives smoother terrain, not more detail.
- Elevations are whole metres, and the seabed is included (negative heights),
  so set the sea level as needed.

The default source is the public [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)
dataset (Terrarium encoding, built from SRTM, GMTED2010, ETOPO1, USGS NED and
other open data; credit it when you publish renders). Any Terrarium
`{z}/{x}/{y}` template can be set in **File ▸ Settings…**. Requests carry no
cookies or referrer, but the tile server sees which tiles you ask for, and so
roughly where. Nothing is downloaded until you click **Download**, and
nothing at all while **Allow fetching elevation tiles from the internet** is
off. The setting is a browser preference, not scene data.

### Exports

**File ▸ Export** writes:

- **VistaScape Scene (.V4S)** — a legacy landscape container.
- **Elevations as ASCII Z**, **GRD** (Surfer 6 ASCII grid) or **DXF**.
- **Ground Colors as TGA** — the colour map as a 24-bit image.

**Image ▸ Save** writes the rendered image as PNG, JPEG, BMP or Targa. PNG and
JPEG are the usual choices; BMP and Targa are uncompressed interchange formats.
Targa honors the scene's run-length setting, which is toggled by Shift-clicking
Save Targa.

**Save 16-bit PNG** and **Save OpenEXR** (also buttons in the Image window) are
for Enhanced renders with the HDR pipeline active (File ▸ Settings… ▸ Enhanced;
the Render button keeps the linear frame for them, so they apply to the last
render only). They are disabled, with a tooltip saying why, for Classic renders
and for loaded pictures.

- The **16-bit PNG** is the display image: exposure (EV), bloom, the tone curve
  and the sRGB encoding, at 16 bits per channel, with no dither and without the
  foreground image overlay. Open it in any editor that reads 16-bit PNG.
- The **OpenEXR** file holds the scene-linear half-float frame as rendered,
  before EV, bloom and the tone curve, uncompressed, top-down, alpha 1. The EV
  and curve the render used are stored as the attributes `vistascapeExposure`
  and `vistascapeToneCurve`. Apply your own exposure and tone mapping in a
  compositor. Animation export stays 8-bit.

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

On touch screens one finger pans the map, or runs the armed tool (brush, path,
placement, water) when one is armed. Two fingers always pinch to zoom about the
point between them and drag to pan, even with a tool armed; a stroke that was
in progress ends cleanly. A double-tap zooms in. A pen uses the tool directly.

## The 3D view

The preview responds to the pointer directly. The tool strip in its corner
selects what a **left-drag** does (a placement mode armed on a screen always
takes the click first):

| Gesture                                 | Effect                                                               |
| --------------------------------------- | -------------------------------------------------------------------- |
| Left-drag (**Orbit** tool, the default) | Orbit the camera around the target.                                  |
| Middle-drag, or `Shift` + left-drag     | Pan the camera and target together.                                  |
| Right-drag                              | Look around (the camera stays put).                                  |
| Wheel                                   | Move toward the terrain under the cursor (along the view on a miss). |
| Double-click                            | Focus: the target moves to the clicked ground, the camera follows.   |
| `Alt` + double-click                    | Focus and move in to a third of the distance.                        |
| **Sun** tool, or hold `L`, and drag     | The sun follows the cursor (declination 0-90).                       |
| `F` or **Frame all**                    | Fit the whole terrain in view.                                       |
| **Fly** tool                            | Left button idle; `WASD`/`QE` fly.                                   |

Each drag is one undo step. While the sun is dragged the preview light moves
at once; in Classic mode the terrain shading is rebuilt on release (the view
says "shading updates on release"). A sun marker shows where the sun is, with
an arrow at the edge when it is off-screen or behind the camera.

On touch screens one finger runs the active tool's drag (orbit, sun, or look
with the Fly tool), two fingers pinch to dolly and drag to pan, and a long
press or a double-tap focuses the terrain under the finger. With a placement
armed, a tap places.

### Saved views

**Save view** stores the camera position, target, bank and lens as a named view
in the scene (`.vscape` only; `.V4S` files do not carry views). Pick one from
the **Views** list, or press `Ctrl+Shift+1` ... `9` to go to the first nine
views in order. The command palette lists _Save view_ and _Go to saved view N_.
Recalling a view respects the camera's axis locks. The **x** button deletes the
most recently saved view.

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

**Sun from date and time** (Enhanced realism). Turn it on and enter the local
date, time, UTC offset (hours east of UTC, daylight saving included) and the
latitude/longitude (north and east positive). The sun's compass position is
computed with a NOAA / Meeus almanac (about 0.01 degree, geometric, with no
atmospheric refraction) and written into the ordinary Azimuth and Declination
fields, so Classic rendering and a `.V4S` export use the same sun. The compass
bearing (clockwise from north) is converted to the scene's azimuth
(counter-clockwise from north, west positive): due east is -90, due west +90.
A sun below the horizon is clamped to declination 0. Each change to the
toggle or to one of the time or place fields is one undo step that restores
both angles together. Setting the direction by hand (the dial, a preset or the
angle fields) switches the computed sun off.

**Shadow softness** (Enhanced realism). Enhanced shadows are drawn from
several shadow maps, finer near the camera and coarser further away, and
past the last one the terrain is shadowed from its baked horizon, so distant
valleys still fall into shade. Their edges are soft like under the real sun:
sharp where the caster touches the ground and wider the further the shadow
falls. Shadow softness scales that edge as a multiple of the real sun disc
(1, the default); 0 gives hard edges. With progressive passes the moving sun
point adds to the same softness.

**Exposure (EV)** and **Tone curve** (Enhanced realism). Enhanced renders are
lit in linear light and mapped to the screen in one final step. Exposure (EV)
brightens or darkens that step in photographic stops (+1 doubles the light)
on top of Brightness. The tone curve decides how bright light rolls off to
white: **AgX** (the default) keeps saturated highlights natural, **ACES** has
more contrast and saturation, and **Soft knee** is the earlier Enhanced curve.
Colours look a little different from Classic, because slot colours are now
treated as display colours and lit physically. Classic rendering ignores both
settings.

**Bloom**, **Bloom threshold** and **Bloom radius** (Enhanced realism). Bright
light glows softly into its surroundings, like light scattering in a camera
lens. Bloom is the fraction of that glow mixed into the picture (0.04 by
default, 0 turns it off). With the threshold at 0 all light glows a little and
the picture's overall brightness does not change; raise it so only light
brighter than that level glows. The radius moves the glow from a tight halo
(0) to a wide one (higher values). Colours with a flare (the water glints and
the sun) glow more strongly while **Flare effects** is on: in Enhanced renders
this glow replaces the Classic flare. The glow has the same size relative to
the picture in the preview and in a large final render, and a tiled render has
no seams. Classic rendering ignores these settings.

### Sky

Controls the sky, horizon, haze, clouds, sun, moon and stars. Cloud coverage,
edge sharpness, altitude, edge brightness and feature size are edited here.
The seed field sets the 32-bit seed of the generated pattern (123456 is the
renderer's startup value). Randomize picks a new seed and generates its clouds
at once; entering a seed or choosing a cloud size also generates. The fractal
detail slider sets
the cloud subdivision depth (0 is off, 6 is the original CloudTextureOn depth).
The cloud pattern can be generated, loaded from a `.CLD`, or imported from an
ordinary image (PNG, JPEG, WebP, BMP, TGA or PCX); an imported picture is
converted to a 256 × 256 density map by luminance, with transparency read as
clear sky.

**Physical sky** (Enhanced realism). Turn it on to colour the sky, the distance
haze and the sun light with a physical atmosphere instead of the sky colour
slots: a blue zenith, a pale horizon, a glow around the sun and a red, dimmer
sun near the horizon. The five atmosphere numbers set the air (Rayleigh)
scattering, the aerosol (Mie) density — raise it for a hazy day — the size of
the glow around the sun (Mie g), the ozone and the ground albedo. The haze
colour slot tints the aerosols. With **Sun from date and time** on, the sky
follows the true sun below the horizon, so dusk and dawn show twilight colours.
Classic rendering, and scenes with the switch off, keep the slot sky. Low-end
GPUs compute the same model per pixel at a lower quality.

**Sky light and ambient occlusion** (Enhanced, no setting). In Enhanced
renders the ambient light on the terrain comes from the sky around it rather
than from one flat colour: slopes facing a bright part of the sky (towards a
low sun, or a pale horizon) catch more of it, overhangs and steep faces less,
and the ground's own bounce light fills from below. The **Ambient** colour
slot and the contrast still set its strength and colour for open, level
ground under a high sun; with **Physical sky** on, it dims and warms as the
sun sets. Hollows, valley floors and the foot of cliffs also see less of the
sky, so they are darkened by **ambient occlusion** computed from the shape of
the landscape. It is recalculated in the background after each terrain change
and is not saved in the scene. Classic rendering is unchanged.

**Volumetric clouds** (Enhanced realism). With Enhanced on, the clouds are
drawn as a real layer of cloud, **Thickness** metres deep above the cloud
altitude, instead of a flat sheet. The cloud pattern, coverage and edge
sharpness still decide where the clouds are; a 3D noise shapes them into
billows, and heavier cover grows taller clouds. They are lit by the sun
(bright, silver-lined edges toward the sun, darker bases) and the sky, take the
cloud colour as their tint, fade into the distance haze, and cast soft shadows
on the terrain and the water. **Density** makes them wispier (lower) or
denser and darker (higher). **Fractal detail** sets how finely their surface
breaks into billows: 0 is smooth, 10 the most ragged. A thickness of 0 keeps the flat layer. The
preview draws the clouds at a reduced resolution (a quarter on low-end GPUs)
to stay interactive; final renders trace every pixel at full quality. Classic
rendering ignores both settings, and an Enhanced render on a GPU without
half-float render targets keeps the flat layer.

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

**Progressive passes**, **Lens aperture** and **Focus distance** (Enhanced
realism). A final render can draw each part of the picture several times,
with a slightly different pixel offset, lens point and sun point each time,
and average the results. This smooths edges, gives shadows the soft edges of
the real sun and, with a lens aperture above 0, adds depth of field. One pass
(the default) is the ordinary render; 8 to 16 passes smooth the edges, and a
strong depth of field needs 32 or more. The render takes about that many
times as long, and Esc still stops it between passes. The lens aperture is
the lens diameter in metres (0 keeps everything sharp; a few metres blur a
landscape's foreground, tens of metres give a miniature look). The focus
distance is how far ahead of the camera the sharp plane lies. The passes need
the HDR pipeline (half-float render targets); the device can lower the
maximum pass count (16 on low-end graphics, 64 on mid-range). The preview and
Classic rendering ignore these settings.

## Landscape screens

### Shading

The **3D surface detail** group comes first: the subdivision level
(off/low/medium/high/ultra, which also drives the subdivision size and depth),
the two roughness gains and horizontal deformation. With **Enhanced** enabled,
it also shows **Smooth shading**: the terrain shades from the smooth heightfield
normal instead of the flat facets, so the coarse 30 m surface stops banding
while the detail mesh keeps its geometry.

Enhanced also smooths the terrain _between_ grid points. The surface follows a
curve through the grid heights instead of straight lines, so faces sweep and
ridges stay continuous rather than breaking into facets. Three sliders control
it:

- **Surface smoothness**: 0 is the old faceted surface, 1 the full smooth
  surface.
- **Peak sharpness**: 0 rounds peaks and ridges into domes, 1 keeps a sharp
  crest at the grid point.
- **Steep-face smoothing**: damps the surface-detail bumps on faces steeper
  than 30° (fully at 55°).

The smooth surface never changes a grid height and never rises above or dips
below the corners of its cell. Horizontal deformation moves vertices along the
surface instead of off it. Smooth shading is always on while the smooth
surface is in use. Classic ignores all of this.

Below it, the tree and snow lines, the boundary roughness, the valley effect,
the cliffs and their strata (with the stacking direction) and the ground and
cliff colour editors. The tree and snow lines are noisy bands; boundary
roughness jitters each cell's effective elevation.

**Material blending** (Enhanced realism, Shading screen). With Enhanced on,
the terrain blends neighbouring colours and textures instead of switching at a
hard line: cliffs fade in around the cliff angle (**Cliff blend**), snow fades
in around the snow line (**Snow blend**), and a sediment colour (Bare 1)
collects in hollows, along wet drainage lines and where erosion deposited
material (**Sediment**). **Wet darkening** darkens wet ground. Textured ground
also gets lighting relief from its texture (**Texture relief**), and **Height
blend** lets the higher parts of one texture (stones, clumps) show through
another at a boundary. The sediment and wetness come from the terrain
analysis, which runs automatically while the feature is on. Setting both
blends and Sediment to 0 gives the classic colour choice.

### Water

Enables waves and sets their length, speed, amplitude, phase and source
direction. Sea level and the water/beach painting tools live with the terrain
and placement screens. Waves animate with each rendered frame; the live phase
is read at save time.

**Enhanced water** (Enhanced realism). The water reflects the sky and the
shore by Fresnel's law — little straight down, almost a mirror at a grazing
angle — and you see into it: **Clarity** is how deep (in metres) the sea stays
see-through, so shallow water shows the beach colour as its bottom and deep
water takes the water colour. **Foam** whitens the shoreline. The four **wave
spectrum** numbers add wind-driven ocean waves (an FFT ocean): amplitude,
choppiness (sharper crests), the wind speed and the fetch, the stretch of open
water the wind has blown over. They come from the wave direction, move with the
wave phase (in real time at 25 frames per second), switch off with Waves, and
repeat every 256 m, softened by a second, larger copy. With the physical sky on
the water reflects its radiance. Lakes made with the tools have no recorded
depth and keep the water colour. Classic rendering ignores all of this; on
low-end GPUs the ocean shades the water but does not move the mesh.

### Tree

Sets the four tree types' density and size, the per-zone type masks and lists,
tree detail, 2D/3D mode and leaf/bend options. Trees are placed procedurally
from the density fields and the terrain/colour zones; individual trees and
houses can also be placed on the map.

**Enhanced vegetation** (Enhanced realism). With Poisson placement on,
**ecological placement** keeps fewer trees on dry ground (ridges and convex
slopes, from the terrain analysis wetness; **Moisture weight**), on slopes
approaching **Max slope**, on the slopes the **Aspect bias** disfavours
(positive = fewer on south-facing slopes) and toward the top of the forest
band; the density settings still set the overall number. Placement stays
deterministic for a seed. **Wind**, **Wind direction** (where it blows toward,
counter-clockwise from north) and **Gust** sway the trees: a still render
shows them at time 0, animation frames move them. In the preview, far 3D trees
draw as impostors baked from the trees' own 3D geometry instead of flat blade
fans. Classic rendering ignores all of this.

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

## Materials panel

**Window ▸ Materials** or the `M` key opens the Materials panel. It is not a
dialog: the 3D preview keeps drawing behind it, so every change is visible as
you make it. It opens docked to the right on wide windows and at the bottom on
narrow ones; drag its title bar to float it or drop it near an edge, or use the
buttons in the title bar. The layout is remembered. The **Colors…** buttons of
the Light, Sky, Terrain, Water, Tree and Placement screens open the panel on
the matching group of slots, the Texture screen's **Materials…** buttons on a
texture group, and the command palette finds any slot by name.

**Slot list.** All 256 colour slots, grouped by role: Sky & light, Terrain
bands (snow, bare, under-tree, highest first), Cliffs, Water & beach, Roads,
Trees and Houses. Each row shows the colour, a texture thumbnail, the slot name
and number, a bar for how much of the terrain the slot paints (a slot used
nowhere is dimmed) and a lock. Slots that no scheme uses are hidden until you
tick **Show unassigned**. **Used only** hides slots the terrain does not paint,
the search box matches names, numbers (`#2b`) and roles, and the role list can
also filter to one of your groups. Click selects, `Shift`+click extends,
`Ctrl`+click toggles. With the list focused, the arrow keys move (`Shift`
extends), `Ctrl+A` selects all visible rows, `Ctrl+C` and `Ctrl+V` copy and
paste, and `Delete` clears the selected slots' textures. Drag a row onto
another to copy onto it.

**Previews.** The colour in each list row and the larger preview at the top of
the inspector are drawn by the renderer itself, not painted as flat boxes:
ground slots show a small lit dome (flat top, steep sides, so slope-dependent
shading and cliff texturing show), water slots a flat patch, and sky slots a
horizon-to-zenith chip (with a disc of the slot's colour for clouds, sun,
ambient and moon). They use the scene's current sun, ambient light, haze,
exposure and texture. The **Classic** / **Enhanced** buttons beside the
inspector preview choose which renderer draws the swatches (Enhanced adds tone
mapping, slope-blended textures and water reflection). Swatches are drawn one
at a time while the app is idle and redrawn when the slot, the lighting or the
Enhanced settings change; until a swatch is ready the row shows the flat colour.

**Editing one slot.** The inspector has an HSV square and hue strip, OKLCH
lightness, chroma and hue sliders (a note appears when a chroma is outside
sRGB and was reduced to fit), a hex field, R/G/B fields, recent colours and the
swatches of the chosen palette. **Eyedropper** picks a colour from the screen
(the browser's eyedropper where there is one, otherwise a click in the 3D
preview); **Pick slot** selects the slot that painted the pixel you click in
the preview. The five attribute bytes are sliders named for what they do:
highlight strength and sharpness, flare strength and radius, and roughness.
The texture block assigns a bundled map (**Bundled…**) or your own image
(**File…**), clears it, and sets the deformation for ground and water slots.
Below it, chips list the shader features that read the slot (Phong or
Blinn-Phong highlight, flare, surface detail roughness, triplanar mapping,
water reflection, aerial perspective, cloud detail, tone mapping, shadow maps)
and which are active now; Enhanced-only features are crossed out in Classic.
**Name** gives any slot your own name.

**Editing several slots.** With more than one slot selected the colour
controls become offsets in lightness, chroma and hue applied to every selected
slot (locked slots stay), and the attribute sliders set the same value on all.
**Copy** and **Paste** move colour, and optionally attributes and texture
(the **Paste** switches), between slots: one copied slot fills every selected
slot, several fill the selection in order, and pasting several onto one slot
runs upward from it. **Swap** exchanges two selected slots' colours. **Spread**
interpolates the slots between the lowest and highest selected slot number with
the fixed truncating arithmetic (endpoints kept). **Gradient…** previews and writes a
smooth run across the selection from editable stops, in OKLCH or RGB. **Lock**
protects slots from Paste, Swap, Spread, Gradient and offsets; **Group…** saves
the selection as a named group. Every action is one undo step.

**Palettes.** **Import palette…** reads GIMP `.gpl`, Photoshop `.act` and
`.ase`, Paint Shop Pro `.pal`, a text file of hex colours or an image (reduced
to 16 colours); the result is saved with the scene. A scene imported from a
`.V4S` offers its own palette too. **Apply to selection** writes the palette's
colours to the selected slots in order, and **Export…** / **Export hex…** save
the chosen palette (or the selected slots) as `.gpl` or a hex list.

**Material toolbar.** **Window ▸ Material Toolbar** shows a thin quick-tweak
strip beside the 3D preview, without opening the panel. It edits the same
selection as the panel. **Pick** arms the slot pick: click the preview and the
slot that painted that pixel is selected (the panel stays closed unless it was
already open). The drop-down chooses a slot by role, **L / C / h** shift the
selected slots' lightness, chroma and hue (relative, like the panel), **Hi**,
**Sh** and **Rg** set highlight strength, sharpness and roughness, the
thumbnail assigns a bundled texture, and **Panel** opens the full Materials
panel on the slot. **Dock** moves the strip to the next edge (bottom, left,
top, right; vertical on the sides) and the cross hides it. Whether it is shown
and where it is docked are remembered in the browser, not in the scene. It is
hidden by default.

Names, groups, locks and saved palettes are stored in the `.vscape` file only.
Colours and attributes are ordinary slot data, so they are written to `.V4S`
exports like before.

## Looks

**Window ▸ Looks** opens a panel of look presets: Golden hour, Overcast,
Winter, Desert, Clear noon and Night, then your own. A look sets the sun, haze,
shadows, contrast, tree and snow lines and the sky and cloud colours; it never
moves the camera or changes the terrain. Each card shows your scene under that
look (drawn while the browser is idle; with no landscape yet a swatch of the
look's sky stands in).

- **Hover** a card to preview the look on the 3D view without changing the
  scene. **Click** to apply it: one undo step, so **Ctrl+Z** restores the
  scene. Colour slots you locked in the Materials panel keep their colours.
- **Save current look** stores the scene's lighting, sky and colours under a
  name. Your looks live in this browser. **Export…** and **Export all mine…**
  write `.vslook` files, **Import…** reads them back (a look whose id is taken
  gets a new one).
- **Compare** opens a before/after view: drag the handle, or focus it and use
  **Left/Right** (Shift for bigger steps, Home/End for the ends). Applying a
  look opens it with the preview before and after; **Compare with current**
  shows the selected look against the scene without applying it;
  **Classic vs Enhanced** renders the scene both ways; **Snapshot A / B** keep
  two preview frames to compare. Snapshots are not saved.
- The palette (**Ctrl+K**) lists every look as "Look: name".

Cloud shape and the physical sky follow the saved scene, so a look that changes
them shows them once applied.

## Render queue

**Image ▸ Render Queue…** (or **Ctrl+K**, "Render queue") opens a panel that
renders many pictures in one go: several saved views, several looks, sizes and
modes, without touching the scene.

- **Views** lists the saved views (**Save view** stores the current camera;
  see Saved views above). Rename them, jump to one with **Go**, or put one in
  the queue with **Queue**. **Add current** saves the camera as a view and
  queues it.
- **Matrix** adds one job for every selected view and every selected look
  (with no look selected, the scene's own look).
- Each **job** has a name, a view (or the current camera), a look, the image
  size, supersampling, Classic or Enhanced, and PNG or JPEG. Reorder, duplicate
  or remove jobs; each shows its status and a small preview once rendered. A
  saved view's focal length is used too. A look that is not bundled is copied
  into the scene file so the queue renders the same elsewhere.
- **Run queue** asks for a folder where the browser can write to one;
  elsewhere (and on Android) the pictures are collected into one ZIP that is
  downloaded when the queue ends. Files are numbered in queue order
  (`01-name.png`). **Pause** holds the queue between jobs, **Cancel** or **Esc**
  stops it (a cancelled ZIP is not saved). A failed job is marked and the
  queue goes on.
- A run never changes the scene: the camera and the look are applied only while
  a job renders. The queue itself is saved in the `.vscape` file and ignored by
  `.V4S` exports. A long queue holds the render slot, so the Render button is
  disabled meanwhile.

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

#### Layers

The edit log is shown as a **layer stack**, newest on top and the source at the
bottom. Nothing in it is baked, so you can change your mind later:

- The checkbox switches a layer off without deleting it. The landscape is
  replayed without it; switch it back on and it returns. Disabled layers are
  skipped everywhere (grid spacing, vertical scale, `.V4S` and elevation
  exports), so an export contains only what is switched on.
- Drag a layer by its `::` handle, or focus a row and press **Alt+Up** or
  **Alt+Down**, to reorder. Edits that depend on the grid size (brush strokes,
  smudges, water tools, stretch, erosion) cannot cross an edit that resizes the
  grid (Enlarge, Shrink, Refine), and resizing edits keep their order. The
  tooltip on a refused move or delete says why. Roughen, Smooth, Erode and
  vertical scale move freely. A resizing edit cannot be switched off or deleted
  while cell edits sit above it.
- Double-click a name to rename a layer. Consecutive brush contacts show as one
  **Brush xN** row that switches, moves and deletes as a unit, and so does a
  water tool's pair of entries.
- **+** opens a layer's parameters (Roughen roughness and feature size, Erode
  iterations, vertical-scale factor, Stretch feature size and valley width and
  strength, Thermal erosion passes, talus angle and rate). Typing a value
  re-plays from that layer up; a run of changes to one field is a single Undo
  step.
- **Solo** shows the landscape as it was up to a layer without changing the
  scene. **Apply** switches off every layer above it (one Undo step);
  **Cancel** returns to the full stack. Any other change ends the solo view.

Every switch, move, rename and re-tune is one Undo step. Replays start from the
nearest cached state, so toggling a late layer is fast and an early one
re-applies the layers above it. Names, switches and order are saved in the
`.vscape` file only; `.V4S` files carry just the resulting landscape.

With **Enhanced** on (File ▸ Settings…), a **Refine** group adds smooth
subdivision. It multiplies the grid by ×2 or ×4 and divides the cell spacing
by the same factor (the result is capped at 4096 samples per side). Every
existing height is kept exactly. The new samples follow a smooth curve that
never overshoots the heights around it, so faces become long curves instead of
facets:

- **Smoothness** blends from straight midpoints (0) to the smooth curve (1).
- **Peak sharpness** sets how peaks and ridges are treated: 0 rounds them into
  domes, 1 keeps a knife edge at the existing samples. The faces between
  samples stay smooth either way.
- **Detail** adds that many metres of relief at the current spacing to the new
  samples. **Detail smoothness** sets how fast it fades at finer levels: 0 adds
  the same slope at every level, 1 halves it per level.
- **Steep-face damping** removes detail from faces steeper than about 30–55°,
  so cliffs stay clean. **Crest ridging** turns the detail on convex crests
  into sharp, continuous ridgelines. Hollows always get less detail, which
  leaves clean channels for erosion.

Refine runs in the background with a progress bar. **Cancel** (or Esc) stops
it and leaves the landscape and the edit log as they were. Refine is an
ordinary edit, so Undo removes it, and `.V4S` and elevation exports write the
refined grid. There is no script command for it. It cannot remove roughness
that is already in the samples, so for a crinkled landscape Shrink first and
then Refine ×2. A good workflow is to generate at 256 or 512, Refine ×4, and
then erode.

With Enhanced on, an **Erosion** group follows Refine. **Thermal erosion**
slides material down every slope steeper than the **Talus angle** (the angle
of repose, 1 to 89 degrees), so cliffs slump into scree. **Iterations** sets
the number of relaxation passes (more passes settle closer to the talus angle)
and **Strength** how much of the excess slope moves per pass. The outer edge
row and column of the landscape stay fixed, and a flat landscape is
unchanged. Like Refine it runs in the background with a progress bar and
**Cancel**, is one ordinary Undo step, and is baked into `.V4S` and elevation
exports.

**Hydraulic erosion** lets rain run over the landscape: each droplet flows
downhill for up to 48 cells, picking up material where it speeds up and
dropping it where it slows, so it cuts gullies and channels and fills small
basins with sediment. **Droplets** sets how many fall per landscape cell (the
count is shown next to the button); **Inertia** how much a droplet keeps its
direction instead of turning straight downhill (higher values give longer,
smoother channels); **Capacity** how much sediment a fast droplet can carry;
**Erosion rate** and **Deposition rate** how quickly it picks material up and
drops the excess; **Evaporation** how quickly it dries up; and **Brush
radius** how wide a path it erodes. Where the droplets fall follows the
scene's random seed, so the same seed gives the same result. The defaults are
a gentle pass; run it again, or raise Droplets, for a stronger effect. On Mega
and larger landscapes keep Droplets at 0.25 or below: a 4098×4098 landscape
then takes about 15 to 20 seconds. It runs in the background with a progress
bar and **Cancel**, is one Undo step, and keeps the outer edge fixed. The
places where sediment settled are remembered for later shading, but are not
saved in the scene file.

Below the Erosion group, Enhanced also offers an **Analysis view**. It colours
the preview with one map computed from the finished landscape: **Flow** (how
much ground drains through each point, so streams and valleys light up),
**Wetness** (where water would collect: large catchments on gentle ground),
**Curvature (mean)** and **Curvature (profile)** (blue for hollows and
valleys, red for ridges and knolls), **Ambient occlusion** (how much of the
sky each point sees, dark in hollows), **Deposition** (where hydraulic erosion
left sediment; without a hydraulic erosion pass it is estimated from
curvature and flow) and **Slope**. The maps are recalculated in the background
after each change and are not saved in the scene. The view affects only the
preview: pick **Off** to return to the normal colours; final renders never
show it.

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

#### Keyframes

The Animation screen also holds a keyframe timeline. Any animatable parameter
can have keys over the path's frames; the camera still follows the path. Keys
are stored in the scene file (`.vscape`) and are not written to legacy
formats.

- **Add keys.** While the Animation screen is open, animatable fields on the
  other screens (haze, brightness, contrast, sun direction, tree line, snow
  line) show a small ◆ button. It adds a key with the field's current value at
  the preview frame. The command palette has "Add key for ..." for every
  animatable setting, and the timeline's _Add a track_ menu lists them all. A
  colour track keys one slot's RGB colour or one of its attribute bytes.
- **Edit keys.** Each track is a row with a diamond per key on a frame ruler.
  Drag a diamond to move it (one undo step per drag), click it to edit its
  frame, value and ease (_Linear_, _Smooth_, or _Step_ which holds the value
  until the next key). RGB keys blend in OKLab/OKLCH, so a red-to-blue fade
  keeps its brightness. Values are clamped to the setting's range.
- **Preview.** _Preview frame_ (shared with the Path screen's frame cursor)
  shows the animated look at that frame. The preview never edits the scene, so
  it does not touch the undo history.
- **Cost.** Every track shows what it costs per frame. Colour slots and most
  settings (haze, exposure, sun size, waves, water clarity, bloom...) are
  free. Sun direction and contrast (_shade map_), tree and snow lines (_colour
  map_) and tree density and size (_tree map_) rebuild a kernel map for each
  frame. The Animation screen warns before an export that uses them and
  estimates the extra time (a planning figure from the grid size, not a
  measurement). Cloud coverage and the physical sky model are not animatable:
  their textures follow the committed scene.
- **Frames.** Keys are stored as frame numbers. If the path gets shorter, keys
  past its end are greyed out and kept.
- **Presets.** _Time-lapse_ keys the sun azimuth and declination over one day
  from the scene's date, UTC offset and location (the imported real-world
  location when there is one); _Weather_ ramps haze and brightness up and back;
  _Seasons_ moves the snow line and the foliage and under-tree colours through
  a year. A preset is one undo step and replaces the keys of any track it
  touches.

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

## Touch layouts (tablet and phone)

On a touch screen the app switches to a touch layout (see **Layout** in
[Settings](#settings) to force one). Inputs and sliders are at least 48 px, buttons at least 24 px, and text is
larger. The desktop layout is unchanged.

**Top bar.** One full-width row: New, **Open ▾**, **Save ▾**, Undo, Redo,
**Render** and Search. **Open ▾**, **Save ▾** and **Help ▾** open a bottom sheet
with large rows instead of a drop-down; a row with a ▸ (Import, Export, Load
Image, Save Image) expands when tapped. The **Render** button is in the bar in
every touch layout (icon only, with its label on a tablet at least 900 px wide).
A tablet at least 900 px wide also shows Panels ▾, swap, Settings, Help ▾ and
fullscreen. A phone, and a narrower tablet, put Settings, Help, the panels,
swap and fullscreen in the **⋯** sheet.
Tap outside a sheet, swipe it down, or press Back to close it.

**Screens.** The screens are the same as on a desktop: three tabs (**Terrain**,
**Landscape**, **Render**), each a list of sections. Tap a section header to open
or close it; only the first section of a tab starts open.

**Phone.** See [Using VistaScape on a phone](#using-vistascape-on-a-phone).

**Tablet.** In landscape the screens are in a panel on the right (drag its edge
to resize it) and a tool rail on the left selects the Orbit, Fly and Sun
tools, and releases an armed map tool. In portrait a tablet is laid out like a
phone: the view above and the screens below.

**Flying.** With the **Fly** tool a stick appears over the 3D view. Push it to
move forward, back and sideways, hold ▲ or ▼ to rise or sink, and switch **»**
on to go faster. A whole flight is one undo step.

**Back button.** On Android, Back closes the topmost sheet, dialog, panel,
Image window or armed map tool before it leaves the app.

**Touch screens.** Every screen is usable with a finger or a pen:

- **Topo map.** One finger pans, or runs the armed tool; two fingers always
  zoom and pan. The map has a button bar with zoom, **Centre on camera** and
  **Centre on target** (the C and T keys), **Move** and swap. With the Move
  tool, drag a marker to move it, or hold a finger on it to select it and see
  its position. Markers and path nodes have larger touch targets.
- **Water.** The river, lake and sea-level tools show their instructions under
  the buttons instead of in a hover tip.
- **Placement.** The **Delete** button (with a bin icon) removes the selected
  object or road cell; tap a tool again to disarm it (instead of Esc).
- **Path.** Under the altitude display, the buttons ⏮ ◀◀ ◀ ▶ ▶▶ ⏭ step the
  frame by one or ten, or jump to the ends. Dragging the display still
  scrubs, and path nodes on the display and the map are easy to grab.
- **Image window.** At 1:1 the five pan targets form a corner pad (the
  Insert, Delete, Home, End and `/` keys). Pinch zooms; double-tap toggles
  Fit and 1:1.
- **Texture.** The bundled-image gallery has tiles of at least 48 px.
- **Help.** The **?** next to a field has a 48 px touch target; a long press on
  any control with a tip shows it.

**No Shift key.** Items that need Shift on a desktop have their own entry:
**Save Image ▸ Save Targa (RLE)…** and the **Gaussian antialiasing** switch on
the Image screen. The **Panels ▾** menu (desktop toolbar and the ⋯ sheet) and
the command palette open the Materials panel, the Looks panel and the Render
queue.

### Using VistaScape on a phone

A phone shows the same screens as a desktop, stacked under the view so every
panel, including the map brushes, Path, Objects and Texture, is available.

- **Layout.** In portrait the view is in the top two fifths of the screen and
  the screens are below it, split 2:3. Turn the phone sideways (landscape) and
  the screens move to a panel beside the view. The split is fixed.
- **View.** One finger looks around, two fingers pinch to move and pan, and the
  stick flies (▲ and ▼ rise and sink, **»** goes faster). The view and the topo
  map share one area: the swap button (⇄, in the corner of either one, and in
  the **⋯** sheet) switches between them. Swap to the map to use a map tool.
- **Screens.** Pick **Terrain**, **Landscape** or **Render**, then open a
  section. **Creation**, **Water**, **Light**, **Sky**,
  **Camera**, **Image** and **Animation** are all there in full.
- **Render.** The **Render** button in the top bar starts a final render (it is
  greyed while one runs). The result opens full screen with the title
  "Render 1280×720". Pinch to zoom and drag to pan. **Share** sends the picture
  to another app, **Save** saves a PNG, and **Fit ⇄ 1:1** toggles the scale.
  Back (the arrow, or the system Back button) returns to the view.
- **Grid size.** A phone offers only the landscape sizes it can handle (Huge
  1026² on a low-end device, Mega 2050² on a mid-range one). Opening a larger
  scene shows a message with **Downsample**, which halves the grid until it
  fits (one undo step per halving). Dismiss the message to keep the full-size
  landscape.

## Command palette

`Ctrl+K` (or `Ctrl+Shift+P`, or the **Search…** button in the menu bar) opens a
search box over everything the app can do. It stays out of text fields, so a
focused field keeps its own keys. Type a few letters; results are ranked by
prefix, word start, substring and loose letter order, and the things you used
recently rise. Use `↑` and `↓` to pick a result.

| Result      | `Enter`                                                                  | `Alt+Enter`                                        |
| ----------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| Setting     | Moves into the value editor under the list; `Enter` again sets the value | Goes to the setting's screen and focuses its field |
| Command     | Runs the menu command (File, Image, Quality, Window, Help, Undo, Redo)   | Same                                               |
| Screen      | Opens the screen's section                                               | Same                                               |
| Help        | Opens that screen's section of the user guide                            | Same                                               |
| Colour slot | Opens the Materials panel on the slot                                    | Same                                               |

A setting's value editor is a number field, a switch or a list, depending on
the setting. Setting a value through the palette is one undo step, like the
screen's own field. Settings that hold several values (positions, vectors)
have no inline editor: `Enter` jumps to their screen instead.

Settings are also found by their script names (`CameraHeight`), and colour
slots by their `SetColor…` names (`SetColorSky`). Menu items and the palette
come from one command list, so a new command shows up in both.

## Keyboard shortcuts

**Global**

| Shortcut                   | Action                                       |
| -------------------------- | -------------------------------------------- |
| `Escape`                   | Stop the running generation or final render. |
| `Ctrl+Z` / `Cmd+Z`         | Undo the last scene edit.                    |
| `Ctrl+Shift+Z` or `Ctrl+Y` | Redo.                                        |
| `Ctrl+K` / `Ctrl+Shift+P`  | Open the command palette.                    |
| `M`                        | Open or close the Materials panel.           |
| `Alt+X`                    | Exit the session.                            |

**Local**

| Shortcut                | Where         | Action                                            |
| ----------------------- | ------------- | ------------------------------------------------- |
| `W` `A` `S` `D` `Q` `E` | 3D view       | Fly the camera; hold `Shift` to go faster.        |
| `F`                     | 3D view       | Frame the whole terrain.                          |
| `L` (held)              | 3D view       | Drag to move the sun.                             |
| `Ctrl+Shift+1` ... `9`  | 3D view       | Go to saved view 1-9.                             |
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

## Installing and working offline

The built app is a progressive web app. Use the browser's **Install** or **Add
to Home screen** command to run it like a native app. After the first online
visit the app starts without a network: the program, the kernel and the
startup scene are stored on the device, and other bundled textures are kept
once used (or all at once with the offline setting in
[Settings](#settings)). When a new version is available a notice with a
**Reload** button appears; the current session is saved first, and the update
waits while a render or animation export is running.

### Sharing and saving on Android

- **Open from another app.** With the app installed, choose VistaScape in the
  share sheet of a file manager or mail app. Scenes (`.vscape`, `.V4S`, `.SCM`,
  `.DEM`) open as landscapes, `.SCR` runs as a script, and PNG or GeoTIFF files
  are imported as heightmaps (you see the import summary first). If the open
  scene has unsaved changes you are asked first, and the restore-last-session
  prompt never covers the shared file. Photos and other image types are not
  opened.
- **Open Landscape picker.** On a phone or tablet the file picker does not
  filter by extension (Android greys out unknown ones); a file of the wrong
  type is refused with a message after you pick it.
- **Saving** downloads the file to the Downloads folder, as in a desktop
  browser.
- **Share.** Where Android allows sharing files, the Image window has a
  **Share** button and the "Rendered…" notification has a **Share** action. Both
  need a tap, because the share sheet only opens from one.
- **Animation exports and script frame output** (`-o`) are written to the
  browser's private storage on disk while they run, so long videos do not fill
  memory. When the run ends a notification offers **Share** (or **Save** where
  sharing is unavailable). The file is deleted from private storage after you
  share it. Keep the screen on and the app in the foreground during an export.
- **Video formats.** MP4 (H.264) is the default on phones and tablets: it is
  encoded in hardware. WebM (VP9) is often slow there. The app checks that the
  device can encode the chosen size and frame rate before it starts; large sizes
  (4K) may be refused, in which case lower the image size.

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
