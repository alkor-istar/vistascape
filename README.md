# VistaScape

VistaScape is a 3D landscape renderer that runs entirely in the browser. It combines a
React 18 + TypeScript + WebGL2 frontend with a Rust compute kernel compiled to WebAssembly
and executed in a Web Worker. Terrain, water, sky, trees, textures, camera paths and final
renders are all handled client-side — there is no backend and no account.

VistaScape implements a classic landscape-rendering workflow in the browser. It reads and
writes several legacy landscape file formats so existing scenes and assets remain usable
(see [Legacy compatibility](#legacy-compatibility)).

## Features

- **Terrain** — fractal and multi-fractal elevation generation, seeded random terrain,
  height editing, smoothing and sampling, with import/export of common elevation formats.
- **Colours and shading** — editable terrain and water colour tables, per-colour attributes,
  lighting and shading controls, and quality presets.
- **Sky and atmosphere** — sky, cloud, haze, sun and moon settings with a live atmospheric
  preview and final-render lighting.
- **Water** — lakes, rivers, sea level and wave parameters, rendered in both preview and
  final output.
- **Trees and objects** — tree distribution and species, houses and objects placed on the
  terrain, and a per-slot texture table.
- **Camera and composition** — camera, target, field of view and roll, light direction,
  topographical map navigation and a real-time 3D preview.
- **Rendering** — progressive preview and a full-quality render, saved as TGA, BMP, PNG or
  JPEG at the configured image size.
- **Animation** — camera paths with nodes, vehicles, speed, targets and rolls, script
  playback, and MP4/WebM export.
- **Scene editing** — undo/redo, autosave, a scripted command interpreter and a JSON scene
  document that is easy to inspect.

VistaScape is under active development. File coverage and some interfaces may change.

## Quick start

Requirements:

- **Node.js 26** (see `.nvmrc`) and npm
- **Rust stable** with the `wasm32-unknown-unknown` target
- **wasm-bindgen CLI 0.2.128** exactly (the kernel pins this version)
- **binaryen** (`wasm-opt`) for release builds
- **Python 3.10+** with NumPy and Pillow for the format tools and the texture manifest check

```sh
# Rust toolchain and target
rustup toolchain install stable --target wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked

# binaryen: Debian/Ubuntu `sudo apt install binaryen`, macOS `brew install binaryen`

git clone <your-fork-url> vistascape
cd vistascape
nvm use            # reads .nvmrc (Node 26)
cd web
npm ci
npm run dev        # http://localhost:5173
```

The first `npm run dev` builds a debug WebAssembly kernel, which takes a little longer than
later starts. A release build (`npm run build`) is roughly 8× faster at runtime.

## Commands

Run these from `web/`.

| Command               | What it does                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run dev`         | Build the debug kernel and start Vite on port 5173.                                            |
| `npm run build`       | Build the release kernel, typecheck, then produce a static bundle in `dist/`.                  |
| `npm run preview`     | Serve the last production build on port 4173.                                                  |
| `npm test`            | Build the debug kernel and run the unit tests with Vitest.                                     |
| `npm run test:kernel` | Run the Rust kernel tests natively with Cargo.                                                 |
| `npm run test:e2e`    | Run the Playwright end-to-end suite.                                                           |
| `npm run lint`        | Run ESLint, Prettier and the Rust formatter/clippy checks.                                     |
| `npm run typecheck`   | Typecheck the frontend with `tsc --noEmit`.                                                    |
| `npm run format`      | Apply Prettier and `cargo fmt`.                                                                |
| `npm run gen:check`   | Verify generated schema, header tables and texture manifest are current.                       |
| `npm run verify`      | Run generated-file checks, lint, typecheck, unit tests, kernel tests and the production build. |

CI runs `npm run gen:check`, `npm run verify`, the Playwright smoke suite and the publish gate.

## Architecture

```
web/
  src/app/        application shell, screens registry, session and worker hooks
  src/scene/      JSON scene document, Zustand store with Immer undo/redo,
                  script interpreter, derived rows, content-addressed blob store
  src/render/     WebGL2 preview and final renderer (shaders, GPU textures)
  src/kernel/     Web Worker entry (worker.ts) and typed Comlink client
  src/screens/    the screen set; widgets come from @/app/ui
  kernel/         Rust crate: format codecs, terrain generation and tools,
                  colour/shade, atmosphere, water, trees, objects, path expansion
  public/textures bundled texture set
android/          Bubblewrap (TWA) config templates for the Play Store build
tools/formats/    Python reference codecs for the legacy formats
docs/             user guide, architecture, Android release, compatibility, format specs, parameter catalogue
```

The kernel is a set of pure functions over typed arrays. The worker owns the single WASM
instance, transfers buffers explicitly, and reports progress through cancellation-aware
callbacks. Large grids live in a content-addressed blob store rather than in the scene JSON,
so undo/redo snapshots stay small.

Screens never touch WebGL directly: they edit the scene store, and the render layer and
derived state react to revision counters.

## Legacy compatibility

VistaScape can read and write the legacy landscape formats `.V4S`, `.SCM`, `.DEM`, `.CLD`
and `.SCR`. Byte-identical round-trips of those files are part of the regression suite, and
the Python codecs under `tools/formats/` are the executable specification that the Rust
codecs are tested against.

Only use files you are entitled to use. The project ships no sample scenes, textures or
other assets taken from third-party software; the bundled texture set is original,
copyright-free artwork.

## License

VistaScape is free software licensed under the **GNU General Public License, version 3
only** (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text and [NOTICE](NOTICE) for
third-party components. Bundled textures are documented in
[`web/public/textures/LICENSE`](web/public/textures/LICENSE).

VistaScape is not affiliated with, endorsed by, or sponsored by the authors or publishers
of any legacy landscape application. Product and format names are used only to describe
interoperability.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, conventions
and pull-request expectations. By contributing you agree that your work is licensed under
`GPL-3.0-only`.
