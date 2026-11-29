# Contributing to VistaScape

Thanks for helping improve VistaScape. This guide covers local setup, the conventions the
codebase relies on, and what a pull request should contain.

## Prerequisites

- Node.js 26 (`.nvmrc`) and npm
- Rust stable with the `wasm32-unknown-unknown` target
- `wasm-bindgen-cli` **0.2.128** exactly — the kernel pins this version and the CLI rejects
  modules built against another one
- `binaryen` (for `wasm-opt` in release builds)
- Python 3.10+ with NumPy (format tools) and Pillow (texture manifest generation)

## Setup

```sh
rustup toolchain install stable --target wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked

nvm use
cd web
npm ci
npm run build:kernel:dev   # generates src/kernel/pkg/; needed before typecheck and tests
npm run dev
```

If `src/kernel/pkg/` is missing, TypeScript and Vitest cannot resolve the kernel types.
Rebuild it after any Rust change with `npm run build:kernel:dev` (or let `npm test` do it).

## Commands

Run these from `web/`:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Debug kernel + Vite dev server on port 5173. |
| `npm run build` | Release kernel, typecheck, production bundle. |
| `npm test` | Debug kernel + Vitest unit tests. |
| `npm run test:watch` | Vitest in watch mode. |
| `npm run test:kernel` | Native Cargo tests for the Rust crate. |
| `npm run test:e2e` | Playwright end-to-end tests. |
| `npm run lint` | ESLint, Prettier and Rust fmt/clippy. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run format` | Apply Prettier and `cargo fmt`. |
| `npm run gen` | Regenerate the scene schema and Rust header tables. |
| `npm run gen:check` | Verify generated schema, header tables and texture manifest are current. |
| `npm run verify` | Full local gate: generated-file checks, lint, typecheck, unit tests, kernel tests and the production build. |

CI runs the publish gate, `npm run gen:check`, `npm run verify` and the Playwright smoke suite.

## Project layout

- `web/src/app` — application shell, layout, screen registry, session and worker hooks.
- `web/src/scene` — plain-JSON scene document, Zustand/Immer store, undo/redo, script
  interpreter, derived state and blob storage for large grids.
- `web/src/render` — WebGL2 preview and final renderer, shaders and GPU texture arrays.
- `web/src/kernel` — worker entry and the typed Comlink client. `pkg/` is generated.
- `web/src/screens` — the editing screens and their dialogs.
- `web/kernel` — Rust crate built natively for tests and to WASM for the browser.
- `tools/formats` — Python codecs that specify the legacy file formats.
- `docs/` — user guide, architecture, compatibility, scene format and legacy format specs.

## Code conventions

### Frontend

- Screens must import widgets from `@/app/ui`, not directly from `react95`. ESLint enforces
  this for `src/screens/**`.
- Route every scene edit through the store so undo/redo and the per-area revision counters
  stay correct. Never store derived rows; recompute them in `scene/derived.ts`.
- A cache keyed on a revision that did not move will show stale output. Bump the right
  revision when the underlying data changes.
- Keep rendering behind `src/render`; screens should not touch WebGL or GPU objects.
- React is pinned to 18.3.1 because react95 4.x depends on an API removed in React 19. Do
  not upgrade React independently.

### Kernel

- The kernel is pure functions over typed arrays. Avoid hidden module state, and pass
  buffers with explicit transfer.
- Long-running jobs must accept a cancellation token and report progress through the
  documented callbacks.
- Do not use `SharedArrayBuffer`; the build must remain statically hostable without COOP/COEP
  headers.
- Keep the WASM surface (`kernel/src/api.rs`) and the typed client in `src/kernel/client.ts`
  in sync.
- `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` must pass.

### Generated files

Do not hand-edit `src/scene/schema.gen.ts`, `src/scene/schema.meta.gen.ts`,
`src/scene/textureManifest.json` or `kernel/src/formats/v4s_fields.rs`. Change the generator
or its inputs and regenerate (`npm run gen`; textures: `python3 scripts/optimize-textures.py`).

### Tests

- Add unit tests for behaviour changes and kernel tests for codec or generation changes.
- Legacy `.V4S` / `.SCM` / `.DEM` round-trips are the regression backbone; preserve
  byte-identical output.
- Do not weaken, skip or delete tests to make a run green. If a fixture is genuinely
  unavailable, document it and make the skip explicit.

## Assets and reference data

- Do not add artwork, sample scenes, manuals, extracted data or reference dumps from any
  third-party application.
- New textures and other assets must be original or compatibly licensed for
  `GPL-3.0-only`, and their provenance must be recorded in `web/public/textures/LICENSE` or
  the relevant directory's licence file.
- Keep binaries, fixtures and build output out of commits. The publish check rejects files
  over 20 MB and legacy asset extensions outside the documented allowlist.

## Before opening a pull request

1. Run `npm run lint`, `npm run typecheck`, `npm test` and `npm run test:kernel`.
2. Run `npm run build` to confirm the production bundle works.
3. Run the publish gate from the repository root:
   `bash scripts/check-publish.sh --staged` (or `--all` for a full working-tree audit).
4. Keep the change focused. Separate refactors from behaviour changes.
5. Describe the user-visible effect, the tests you ran, and any known gaps. Include a
   screenshot or short recording for UI changes.

## Licensing of contributions

VistaScape is licensed under `GPL-3.0-only`. By submitting a contribution you confirm that
you have the right to license it under those terms and that it contains no material you
cannot redistribute.
