# SCR — Legacy script

A `.SCR` file is a text script of commands and camera-frame lines. The app runs
scripts with **File ▸ Run Script…** and uses the same language for the path
export/import form.

## File syntax

- The file is byte-per-character (Latin-1). Decode it as Latin-1, not UTF-8,
  so legacy paths with accented bytes survive.
- **Line 1** must be exactly:

  ```
  Vista Script File
  ```

- **Line 2** is skipped, whatever it contains.
- Later lines: CR/LF or LF line endings; tabs become spaces; a DOS end-of-file
  byte (0x1A) is ignored.
- A blank line is ignored.
- `Rem …` and any line whose first character is `;` are comments.
- The first whitespace-separated word is the command; the rest are arguments.
  Commands are matched case-insensitively. **There is no quoting**, so a path
  cannot contain spaces.
- A line whose first non-space character is a digit, `-` or `+` is a **frame
  line**: six comma-separated numbers

  ```
  X, Y, Z, Bank, Heading, Pitch
  ```

  All six are required. The values are metres and degrees.

Unknown commands and malformed frame lines are reported; the run continues, as
the legacy runner does. `Stop` and `Exit` end the run.

## Command groups

The exact spelling and argument list of every command is generated in
[`docs/parameters.md`](../parameters.md) and the app's command table
(`web/src/scene/script/commandTable.json`). The groups are:

| Group | Examples | Effect |
| --- | --- | --- |
| Comments and flow | `Rem`, `;`, `Stop`, `Pause`, `Exit` | Comments, stop, ask to continue, quit. |
| Camera and light | `CameraX/Y/Z`, `CameraXYZ`, `TargetX/Y/Z`, `TargetXYZ`, `Bank`, `Heading`, `Pitch`, `FocalLength`, `FieldOfView`, `CameraHeight`, `SunAzimuth`, `SunDeclination`, `SetColorExposure`, `SetColorContrast`, `ShadowsOn/Off`, `LightingRoughness` | Set camera, lens and lighting values. |
| Sky and clouds | `SkyOn/Off`, `HorizonOn/Off`, `Haze`, `CloudOn/Off`, `CloudDensity`, `CloudHardness`, `CloudAltitude`, `CloudLoad`, `CloudRandom`, `CloudNumber` | Sky, haze and cloud settings; load or generate a cloud pattern. |
| Terrain and generation | `RandomSeed`, `GenerateFractal`, `Fractalize`, `Stretch`, `Smooth`, `Erode`, `Enlarge`, `SetAltitude`, `MakeRiver`, `MakeLake`, `VerticalScale`, `SeaLevel`, `ExaggerationOn/Off` | Generate or edit the grid. |
| Trees and texture | `TreeOn/Off`, `Tree1Density` … `Tree4Density`, `TreePalmSize` … `TreePineSize`, `TreeDetailLow/Medium/High`, `Tree2D/3D`, `TextureOff`, `AltitudeTextureLow/Medium/High`, `CloudTextureOn/Off` | Tree and surface-detail settings. |
| Colours | `SetColorSky`, `SetColorHaze`, `SetColorWater1` … `SetColorRoad4`, and the other `SetColor*` commands | Write a colour slot (RGB). |
| Files | `LoadLandscape`, `LoadDEM`, `LoadBinaryDEM`, `LoadScheme`, `LoadCMap`, `LoadTarga`, `LoadBMP`, `LoadJPG` | Open a scene, elevations or an image. `LoadLandscape` on a `.SCM` applies the full header. |
| Image and render | `Render`, `RewriteImage`, `SaveTarga`, `SaveBMP`, `SaveJPG`, `SavePCX`, `AutoSaveOn/Off` | Render and save the image window. |
| Output control | `-o<base>`, `-t<type>` command-line options | Frame-series stem and format. |
| Accepted but inactive | `LoadPCX`, stereo loaders, 8-bit display switches, sun/moon position setters, `Spawn`, `SetPriority*` | Accepted for compatibility; reports a warning or does nothing because the feature is out of scope. |

Argument conventions:

- Integer fields truncate the numeric argument to an integer.
- Ranges are those in [parameters.md](../parameters.md). Some setters clamp,
  some store the typed value; the catalog states which.
- A path argument is one word. Use a path without spaces.

## Frame lines and animation

A frame line sets the camera directly and renders one frame when the script is
run in animation mode:

1. write the six camera values;
2. force polygon size 1 and re-derive the light and colour/shade maps;
3. render;
4. save the frame as `<base>NNNNN.<ext>` with a **zero-based** counter;
5. advance the wave phase by one frame.

`-o<base>` sets the stem and enables autosave; `-t` selects the frame type
(`png`, `jpg`, `bmp`, `tga`; PNG is the default in this app). Without `-o`,
autosave is off.

## Path export and import

**Path ▸ Export path** writes a different `.SCR` shape:

```
Vista Script File
CameraX, CameraY, CameraZ, Bank, Heading, Pitch (delta)
x, y, z, bank, heading, pitch
…
```

The header line is followed by one frame line per expanded path point, each
formatted with fixed decimals. A `(delta)` column may follow from the second
line onward.

The import is necessarily approximate: the file stores the expanded frames of
a spline, not the control nodes, so the curve cannot be inverted exactly. The
Path screen therefore:

- creates one node per frame at the frame position;
- estimates the speed from the median frame spacing (or uses an explicit
  speed);
- resets the spline to B-spline, air vehicle, avoid-terrain off, open loop;
- drops camera angles, targets and rolls (they are derived from the nodes);
- reports every approximation in a status panel beside the Import button,
  including skipped or unparsable lines and a missing header.

A plain list of frame lines without the second header line imports too.

## Quality presets

The **Quality** menu runs bundled presets that set a consistent group of
parameters:

| Preset | Main settings |
| --- | --- |
| Low | textures off, cloud texture off, 2D trees |
| Medium | altitude texture low, cloud texture off, 3D trees, medium tree detail |
| High | altitude texture medium, cloud texture on, 3D trees, high tree detail |
| Ultra | altitude texture high, cloud texture on, 3D trees, high tree detail |
| User | no changes; leaves the current settings |

The app applies the same values through named presets rather than executing a
file, but a script can set each value with the commands above.

## Validation

- Reject a file whose first line is not `Vista Script File`.
- Reject a frame line that does not contain exactly six comma-separated
  numbers.
- Report an unknown command and continue.
- Do not resolve a relative path against an installation directory; script
  paths are relative to the picked file or absolute.
