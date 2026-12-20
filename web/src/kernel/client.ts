import * as Comlink from 'comlink';

import type {
  GeneratedSource,
  LakeOptions,
  RiverOptions,
  SeaLevelResult,
  TerrainEdit,
  TerrainGrid,
  WaterToolGrid,
} from '@/scene/terrain';

import type {
  DecodedTextureImage,
  ElevationFormat,
  ExpandPathRequest,
  ExportOptions,
  GridReply,
  EditRunOptions,
  KernelRunOptions,
  KernelWorkerApi,
  ParsedHeightGrid,
  TextureMipChain,
  TextureTableEntry,
  TerrainAnalysisParams,
} from './worker';

import { GRID_SIZES } from '@/scene/terrain';

import { runsOnGenerationLane } from './editLanes';
import { announceLongJob } from './jobEvents';

export type {
  DecodedTextureImage,
  TerrainAnalysisParams,
  ExpandPathRequest,
  ParsedHeightGrid,
  PathNode,
  PathSettings,
  TextureLevelRecord,
  TextureMipChain,
  TextureTableEntry,
} from './worker';

/**
 * Typed main-thread handle to the kernel worker.
 *
 * `ping` transfers its input buffer: the caller's `Uint8Array` is detached
 * afterwards (its `byteLength` becomes 0). That is the intended behaviour for
 * scene-sized grids — copy first if you need the input again.
 *
 * Every grid-taking call (`applyEdit`, `colorMap`, `seaLevel`, the water tools,
 * `waveHeights`, `shadeMap`, `treePlacement`, `treeInstances`,
 * `houseInstances`, `exportElevations`) **clones** its input grid into the
 * worker, so the grid the caller passes stays readable while the call is in
 * flight. That clone is 8.4 MB per call for a 2050² (Mega) grid and 33.6 MB for
 * a 4098² (OhMyGod) one, which is why the batched passes hand over a
 * {@link KernelClient.privateGrid} copy instead: the call then *moves* that
 * copy's buffer, and the copy is invisible to the renderer, so detaching it
 * costs nothing. The batched passes are the colour-map drain (five calls over
 * one grid) and the wave field (one call per phase change, i.e. per animation
 * frame), which share one copy through `GridRelay` (`@/kernel/relay`).
 *
 * The one-shot callers keep cloning because their input is the live or cached
 * grid: the water tools, a `seaLevel` edit over a published grid, and
 * `exportElevations` (whose scaled input is often a fresh bake already). A
 * private copy there would cost exactly the bytes it saves — and its detached
 * window would hide the grid the topo map and the preview read.
 *
 * `applyEdit` is the exception: the replay chain (`scene/terrain.ts`) makes one
 * private copy of the grid it starts from and hands the kernel each edit's
 * result, so an N-edit replay costs one copy instead of N clones.
 *
 * ## The private-grid contract
 *
 * A grid from `privateGrid` is owned by the kernel while a call with it is in
 * flight:
 *
 *  - its `data` buffer is detached (a zero-length `data`) until the call
 *    resolves; never read it in that window, and never show it to the
 *    renderer or the UI (they must read the source grid);
 *  - the buffer comes back in the same reply (zero-copy) and is reattached, so
 *    the same object can be passed to call after call — but the *contents* are
 *    the copy's, so a changed source needs a new `privateGrid`;
 *  - a call on the same copy while one is out waits for the first to settle;
 *  - if the call rejects (the worker was torn down, `dispose`), the buffer is
 *    **gone**: the copy is left empty (`data.length === 0`) and any later call
 *    with it throws instead of silently reading an empty grid. Make a new copy
 *    from the still-intact source (`GridRelay` in `@/kernel/relay` does that
 *    automatically).
 *
 * ## Publishing
 *
 * `applyEdit` on a private grid returns a private grid — its buffer is a fresh
 * kernel result nothing else aliases, so a replay chain keeps moving it edit
 * after edit. A grid is private only while it is unpublished: call
 * `shareGrid(grid)` at the moment the grid is handed to the renderer/document
 * (the replay result that becomes `state.grid`), and from then on the kernel
 * clones it like any other grid. Nothing a renderer, the topo map or the replay
 * cache can read is ever moved.
 */
export interface KernelClient {
  version(): Promise<string>;
  ping(data: Uint8Array): Promise<Uint8Array>;
  /** Generate a fractal grid; `options.onProgress` receives 0..1 fractions. */
  generate(source: GeneratedSource, options?: KernelRunOptions): Promise<TerrainGrid>;
  /**
   * A **private copy** of `grid` whose buffer the kernel calls may take
   * ownership of (see the contract above). Copying once and passing the copy to
   * a batch of calls replaces one worker-bound clone per call with one copy.
   */
  privateGrid(grid: TerrainGrid): TerrainGrid;
  /**
   * **Publish** `grid`: stop treating it as a kernel-private copy, so the
   * kernel clones it like any other grid from now on (see the contract above).
   * Call it when a grid is handed to the renderer/document.
   */
  shareGrid(grid: TerrainGrid): void;
  /**
   * Apply one edit-log entry. The input grid is left intact.
   *
   * A long-running kind (`GENERATION_LANE_EDIT_KINDS`, `./editLanes`) runs on
   * the generation lane: `options.onProgress` receives 0..1 fractions and
   * `cancelGeneration(options.token)` rejects the call with `cancelled`
   * (`isCancelledError`). Its input is always cloned, never moved, so a call
   * re-issued after another token's cancel still has it. Every other kind runs
   * on the main lane as before and ignores `options`.
   *
   * `options.onDeposition` receives a `hydraulicErosion` edit's deposition
   * map (`EditRunOptions`) just before the call resolves.
   */
  applyEdit(
    grid: TerrainGrid,
    seed: number,
    edit: TerrainEdit,
    options?: EditRunOptions,
  ): Promise<TerrainGrid>;
  /**
   * Expand the camera path into 12 interleaved floats per frame:
   * `x, y, z, bank, heading, pitch, targetX, targetY, targetZ, hasTarget,
   * segment, 0`. `token` is accepted for symmetry and ignored (the expansion
   * is fast and not cancellable).
   */
  expandPath(request: ExpandPathRequest, token?: number): Promise<Float32Array>;
  /** ASCII Z / GRD / DXF text for the current grid. */
  exportElevations(
    grid: TerrainGrid,
    format: ElevationFormat,
    options: ExportOptions,
  ): Promise<string>;
  /** The surface colour map for a grid. `overlay` is the water slots. */
  colorMap(grid: TerrainGrid, params: string, overlay?: Uint8Array): Promise<Uint8Array>;
  /** The sea-level edit: the shifted heights plus the water/beach slots. */
  seaLevel(grid: TerrainGrid, sea: number, seed: number): Promise<SeaLevelResult>;
  /** Create lake (D7 §6.1/6.3). */
  makeLake(grid: TerrainGrid, options: LakeOptions): Promise<WaterToolGrid>;
  /** Create river (D7 §6.2/6.3). */
  makeRiver(grid: TerrainGrid, options: RiverOptions): Promise<WaterToolGrid>;
  /** The wave height at every buffer sample, float32 row-major. */
  waveHeights(grid: TerrainGrid, params: string): Promise<Float32Array>;
  /**
   * The shade map for a grid, optionally with the tree stamp and the
   * house stamp. `objects` is the document's placed objects as
   * `[col, row, code]` triples.
   */
  shadeMap(
    grid: TerrainGrid,
    params: string,
    treeCodes?: Uint8Array,
    treeParams?: string,
    objects?: Int32Array,
  ): Promise<Uint16Array>;
  /**
   * The tree placement map: one object code per cell. With `colorParams`
   * (and the water/road `overlay`) the kernel places from the pre-cliff colour
   * map it builds itself; without, it reads `colorMap` as is. `storedCodes`
   * (a loaded scene's auto-tree codes) is used verbatim instead of planting
   * (TR12). `wetness` (one byte per buffer sample, the terrain analysis'
   * wetness channel) feeds the Enhanced ecological placement.
   */
  treePlacement(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    params: string,
    colorParams?: string,
    overlay?: Uint8Array,
    storedCodes?: Uint8Array,
    wetness?: Uint8Array,
  ): Promise<Uint8Array>;
  /** The per-tree instance records. */
  treeInstances(grid: TerrainGrid, codes: Uint8Array, params: string): Promise<Float32Array>;
  /**
   * The extra instance records of multi-tree cells (a zone density above 256 in
   * Poisson mode). Takes the same zone inputs as `treePlacement` plus its codes.
   */
  treeExtraInstances(
    grid: TerrainGrid,
    colorMap: Uint8Array,
    codes: Uint8Array,
    params: string,
    colorParams?: string,
    overlay?: Uint8Array,
  ): Promise<Float32Array>;
  /** The packed tree mesh templates. */
  treeTemplates(params: string): Promise<Float32Array>;
  /** The per-house instance records, `[col, row, code]` triples in. */
  houseInstances(grid: TerrainGrid, objects: Int32Array, params: string): Promise<Float32Array>;
  /** The packed house templates. */
  houseTemplates(): Promise<Float32Array>;
  /** The 256-entry strata pattern table (constant). */
  strataPattern(): Promise<Uint8Array>;
  /** The 10 000-entry star table. */
  starMap(seed: number): Promise<Uint8Array>;
  /** The 256-entry cloud density → colour table. */
  cloudTable(
    coverage: number,
    sharpness: number,
    edgeBrightness: number,
    rgb: [number, number, number],
  ): Promise<Uint8Array>;
  /** A generated cloud density bitmap. */
  cloudPattern(size: number, seed: number): Promise<Uint8Array>;
  /** The volumetric clouds' tileable 3D noise (`size³` RGBA8, x fastest). */
  cloudNoise(size: number, seed: number): Promise<Uint8Array>;
  /**
   * One FFT ocean tile (Enhanced `fftWaves`): `params` is `[size, tile_m,
   * wind_speed, fetch_km, direction_deg, amplitude, choppiness, time_s]`.
   */
  oceanTile(params: number[], seed: number): Promise<Float32Array>;
  /**
   * The physical sky's transmittance (`tw × th`) then multi-scattering
   * (`ms²`) tables as RGBA binary16 texels (`kernel/src/sky.rs`).
   */
  skyLuts(
    atmosphere: number[],
    transmittanceWidth: number,
    transmittanceHeight: number,
    multiScatterSize: number,
  ): Promise<Uint16Array>;
  /**
   * The Cloud Texture dialog's *Landscape -> Cloud* conversion:
   * the height grid as a 256 × 256 density bitmap, normalised against the
   * stored range pair (/), see docs/architecture.md
   * rule 7.5.
   */
  cloudFromLandscape(
    grid: TerrainGrid,
    minElevation: number,
    maxElevation: number,
  ): Promise<Uint8Array>;
  /**
   * Decode the *PCX image* the bundled `Cloud/*.cld` samples are (docs/formats/
   * cld.md). Not the `.CLD` load path: the renderer reads that as 64 KiB raw
   * (, see `scene/cloudPattern.ts`).
   */
  parseCld(data: Uint8Array): Promise<Uint8Array>;
  /** Encode a 256 × 256 density bitmap as that PCX (the samples' old format). */
  writeCld(pixels: Uint8Array): Promise<Uint8Array>;
  /** The 256-entry texture table at the start of a `.V4S` "objects" section. */
  parseTextureTable(data: Uint8Array): Promise<TextureTableEntry[]>;
  /** Decode a BMP/TGA/PCX texture image (PNG/JPEG/WebP are the browser's). */
  decodeTextureImage(data: Uint8Array, ext: string): Promise<DecodedTextureImage>;
  /** The nine-level mip chain of an RGBA8 image. */
  textureMips(data: Uint8Array, width: number, height: number): Promise<TextureMipChain>;
  /** One slot's embedded pixels from a `.V4S` "objects" section. */
  /** One slot's blob from an "objects" section read at file offset `sectionStart`. */
  decodeTextureBlob(data: Uint8Array, slot: number, sectionStart: number): Promise<TextureMipChain>;
  /**
   * The terrain analysis layers for `grid` (`scene/terrainAnalysis.ts`): a
   * generation-lane job, cancellable with `cancelGeneration(options.token)`.
   * `water` (the sea's water slots) and `deposition` (the hydraulic map) are
   * optional, in the grid's buffer layout.
   */
  terrainAnalysis(
    grid: TerrainGrid,
    params: TerrainAnalysisParams,
    water: Uint8Array | null,
    deposition: Uint8Array | null,
    options?: KernelRunOptions,
  ): Promise<Uint8Array>;
  /** Cancel the generation-lane job (a generation or a long edit) running under `token`. */
  cancelGeneration(token: number): Promise<void>;
  /** Parse a `.V4S`/`.SCM`/Vista `.DEM` file into the scene container. */
  parseV4s(data: Uint8Array): Promise<Uint8Array>;
  /** Serialise a scene container back to file bytes. */
  writeV4s(container: Uint8Array): Promise<Uint8Array>;
  /** Parse an ESRI ASCII grid / USGS ASCII DEM into the imported grid. */
  parseHeightData(data: Uint8Array, format: 'esri-ascii' | 'usgs-ascii'): Promise<ParsedHeightGrid>;
  /**
   * Convert float metres (row 0 = south) into the imported grid. The 16-bit
   * PNG and GeoTIFF decoders call this after their own sample extraction.
   */
  heightGridFromValues(
    values: Float32Array,
    width: number,
    height: number,
    cellX: number,
    cellY: number,
    originX: number,
    originY: number,
  ): Promise<ParsedHeightGrid>;
  /** Terminate the workers (calls in flight reject; the next call boots new ones). */
  dispose(): void;
}

/**
 * Comlink does not proxy function arguments automatically: a bare function is
 * structured-cloned and throws. `Comlink.proxy` turns it into a callable proxy.
 */
function proxyCallback(
  callback: ((fraction: number) => void) | undefined,
): ((fraction: number) => void) | undefined {
  return callback ? Comlink.proxy(callback) : undefined;
}

/** The grid samples a generated source produces (0 when the size is unknown). */
function generatedSamples(source: GeneratedSource): number {
  const edge = GRID_SIZES[source.size];
  return typeof edge === 'number' ? (edge + 2) * (edge + 2) : 0;
}

/** The error a call rejects with when its generation was cancelled. */
export const CANCELLED = 'cancelled';

/** True for the rejection of a call whose kernel worker was cancelled. */
export function isCancelledError(error: unknown): boolean {
  return error instanceof Error && error.message === CANCELLED;
}

/**
 * When a lane's worker is replaced to hand its memory back. A WebAssembly
 * memory only grows (its high-water mark is kept for the worker's life), so
 * after one 4096² job a phone would keep hundreds of MB it no longer needs.
 * The kernel is stateless per call, so replacing an *idle* worker loses
 * nothing: the next call boots a fresh one.
 */
export interface LaneRecyclePolicy {
  /** A job over this many grid samples recycles its lane as soon as it is idle. */
  bigJobSamples: number;
  /**
   * Milliseconds of idleness after which an idle lane is recycled, or null
   * for never. Read when the lane goes idle (so it may follow the quality
   * tier): the low tier gives memory back sooner.
   */
  idleMs?: () => number | null;
}

/** A 2048² grid (and anything larger) recycles its lane once the job is done. */
export const BIG_JOB_SAMPLES = 2048 * 2048;

export const DEFAULT_RECYCLE_POLICY: LaneRecyclePolicy = { bigJobSamples: BIG_JOB_SAMPLES };

export interface KernelClientOptions {
  recycle?: LaneRecyclePolicy;
}

/** Why a recycled lane's worker was terminated (no call is in flight then). */
const RECYCLED = 'kernel lane recycled';

/** One kernel worker, booted lazily and rebooted after a teardown. */
interface KernelLane {
  call<T>(run: (api: Comlink.Remote<KernelWorkerApi>) => Promise<T>): Promise<T>;
  /** Record that a job of `samples` grid samples runs on this lane (the recycle trigger). */
  note(samples: number): void;
  /** Terminate the worker: every call in flight on it rejects with `reason`. */
  teardown(reason: string): void;
}

function createLane(name: string, policy: LaneRecyclePolicy = DEFAULT_RECYCLE_POLICY): KernelLane {
  let worker: Worker | null = null;
  let remote: Comlink.Remote<KernelWorkerApi> | null = null;
  let abort: { promise: Promise<never>; reject: (error: Error) => void } | null = null;
  let inFlight = 0;
  let heaviest = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const teardown = (reason: string) => {
    clearIdle();
    heaviest = 0;
    worker?.terminate();
    abort?.reject(new Error(reason));
    worker = null;
    remote = null;
    abort = null;
  };

  const boot = () => {
    if (remote && abort) return { remote, abort: abort.promise };
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name });
    // A module worker that fails to load (a link error when the generated
    // `pkg/` glue is stale, a failed fetch) only fires `error` and goes quiet:
    // Comlink would then wait forever, and so would everything awaiting the
    // kernel (the final render's `whenRenderInputsSettled`). Reject instead.
    const booted = worker;
    booted.addEventListener('error', (event) => {
      event.preventDefault();
      if (worker !== booted) return;
      teardown(
        event.message ? `kernel worker failed: ${event.message}` : 'kernel worker failed to load',
      );
    });
    remote = Comlink.wrap<KernelWorkerApi>(worker);
    let reject!: (error: Error) => void;
    const promise = new Promise<never>((_, rejectFn) => {
      reject = rejectFn;
    });
    // Nobody may be waiting when the worker is torn down.
    promise.catch(() => undefined);
    abort = { promise, reject };
    return { remote, abort: promise };
  };

  /** The lane just went idle: recycle after a big job, or arm the idle timer. */
  const settle = () => {
    if (inFlight > 0 || !worker) return;
    if (heaviest >= policy.bigJobSamples) {
      teardown(RECYCLED);
      return;
    }
    const idleMs = policy.idleMs?.() ?? null;
    if (idleMs !== null && idleMs >= 0) {
      clearIdle();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (inFlight === 0) teardown(RECYCLED);
      }, idleMs);
    }
  };

  return {
    call: (run) => {
      clearIdle();
      inFlight += 1;
      let current: ReturnType<typeof boot>;
      try {
        current = boot();
      } catch (error) {
        inFlight -= 1;
        throw error;
      }
      return Promise.race([run(current.remote), current.abort]).finally(() => {
        inFlight -= 1;
        settle();
      });
    },
    note: (samples) => {
      if (Number.isFinite(samples)) heaviest = Math.max(heaviest, samples);
    },
    teardown,
  };
}

/**
 * The kernel runs synchronously inside its worker, so a `cancelGeneration`
 * message would only be read after the generation it should stop has
 * finished. Cancelling therefore terminates a worker.
 *
 * So that a cancel never takes innocent calls down with it, the cancellable
 * calls — `generate` and the long-running edit kinds (`./editLanes`) — run on
 * a worker of their own (the *generation lane*); every other call (atmosphere
 * tables, colour maps, file parsing, short edits, …) runs on the main lane,
 * which a cancel never touches. Terminating the generation lane rejects the
 * cancelled call with `cancelled`; any other job that was queued on the same
 * worker under a different token (a superseded one, or a token-less call) is
 * re-issued transparently on the freshly booted worker — its arguments are
 * structured-cloned, not transferred, so they are intact.
 * The kernel is stateless per call, so nothing is lost by a reboot.
 */
export function createKernelClient(options: KernelClientOptions = {}): KernelClient {
  const policy = options.recycle ?? DEFAULT_RECYCLE_POLICY;
  const main = createLane('vistascape-kernel', policy);
  const generation = createLane('vistascape-kernel-generate', policy);
  const call = main.call;
  /** Tokens of the generations in flight, and those a cancel has hit. */
  const running = new Set<number>();
  const cancelled = new Set<number>();
  /**
   * The grid objects `privateGrid` created. Only these are ever moved into the
   * worker: everything else is structured-cloned, so a caller that has not
   * opted in keeps its grid readable mid-call.
   */
  const privateGrids = new WeakSet<TerrainGrid>();
  /**
   * Grids that were ever moved as a private copy. Comlink's `transferCache` is
   * a `WeakMap` keyed by the object and cannot be cleared, so a later clone
   * call must not pass this object identity again (see `passGrid`).
   */
  const everPrivate = new WeakSet<TerrainGrid>();
  /** The call a private grid's buffer is out in, so a second one can wait. */
  const busy = new WeakMap<TerrainGrid, Promise<unknown>>();

  /**
   * Run one grid-taking call. A private grid is moved into the worker and its
   * buffer reattached from the reply; any other grid is passed as before (the
   * structured clone), and `input` stays null so nothing is reattached.
   *
   * A non-private call passes a **fresh wrapper** around the grid, never the
   * grid object itself. `Comlink.transfer` remembers the transfer list in a
   * `WeakMap` keyed by the object (`transferCache`), so an object that was
   * ever moved as a private copy would keep posting its buffer as transferable
   * even after `shareGrid` — the clone path would detach the published grid and
   * the worker would not send it back. A new object per clone call has no cache
   * entry, so it is structured-cloned normally.
   */
  const passGrid = async <T>(
    grid: TerrainGrid,
    invoke: (sent: TerrainGrid, transferInput: boolean) => Promise<GridReply<T>>,
  ): Promise<T> => {
    main.note(grid.width * grid.height);
    if (!privateGrids.has(grid)) {
      const sent = everPrivate.has(grid)
        ? ({ width: grid.width, height: grid.height, data: grid.data } as TerrainGrid)
        : grid;
      return (await invoke(sent, false)).result;
    }
    // Two calls on one copy at once would hand Comlink a detached buffer: let
    // the first settle (it restores the buffer) before the second starts.
    const pending = busy.get(grid);
    if (pending) await pending.catch(() => undefined);
    if (grid.data.byteLength === 0) {
      throw new Error(
        'this private grid has no buffer left (an earlier kernel call failed); copy it again with privateGrid()',
      );
    }
    const settled = (async () => {
      try {
        const reply = await invoke(Comlink.transfer(grid, [grid.data.buffer as ArrayBuffer]), true);
        if (!reply.input) {
          throw new Error('the kernel did not send this private grid’s buffer back');
        }
        grid.data = new Int16Array(reply.input);
        return reply.result;
      } catch (error) {
        // The worker took the buffer and did not (or cannot) return it: the
        // copy is gone. Leave it empty so a later call fails loudly instead of
        // reading a stale-looking empty grid.
        grid.data = new Int16Array(0);
        throw error;
      }
    })();
    busy.set(grid, settled);
    try {
      return await settled;
    } finally {
      if (busy.get(grid) === settled) busy.delete(grid);
    }
  };

  /**
   * Run one job on the generation lane under `token` (0: not cancellable).
   * `run` may be called again: when another token's cancel tears the shared
   * worker down, this job was not cancelled and is re-issued on the new
   * worker, so `run` must not transfer (move) its arguments.
   */
  const runJob = async <T>(
    token: number,
    run: (api: Comlink.Remote<KernelWorkerApi>) => Promise<T>,
  ): Promise<T> => {
    if (token !== 0) running.add(token);
    // The generation lane runs the long jobs: let the autosave flush first.
    announceLongJob();
    try {
      for (;;) {
        try {
          return await generation.call(run);
        } catch (error) {
          // Another token's cancel tore the shared generation worker down:
          // this call was not cancelled, so run it again on the new worker.
          const foreign = isCancelledError(error) && (token === 0 || !cancelled.has(token));
          if (!foreign) throw error;
        }
      }
    } finally {
      running.delete(token);
      cancelled.delete(token);
    }
  };

  /** Mark an edit's result private when its input was (`owned`, read before the call). */
  const adoptEditResult = (owned: boolean, result: TerrainGrid): TerrainGrid => {
    // An edit applied to a private grid returns a private grid: its buffer
    // is a fresh kernel result nothing else aliases, so the replay chain's
    // next edit moves it instead of cloning it. `shareGrid` gives the chain's
    // last result back to the app before anything else can read it.
    if (owned) {
      privateGrids.add(result);
      everPrivate.add(result);
    }
    return result;
  };

  return {
    version: () => call((api) => api.version()),
    ping: (data) => call((api) => api.ping(Comlink.transfer(data, [data.buffer as ArrayBuffer]))),
    privateGrid: (grid) => {
      if (grid.data.byteLength === 0) {
        throw new Error(
          'cannot copy a grid whose buffer is out in a kernel call; copy it before handing it to the kernel',
        );
      }
      const copy: TerrainGrid = {
        width: grid.width,
        height: grid.height,
        data: grid.data.slice(),
      };
      privateGrids.add(copy);
      everPrivate.add(copy);
      return copy;
    },
    shareGrid: (grid) => {
      privateGrids.delete(grid);
    },
    generate: (source, options) => {
      const token = options?.token ?? 0;
      generation.note(generatedSamples(source));
      return runJob(token, (api) =>
        api.generate(source, proxyCallback(options?.onProgress), token),
      );
    },
    terrainAnalysis: (grid, params, water, deposition, options) => {
      const token = options?.token ?? 0;
      generation.note(grid.width * grid.height);
      // Cloned, never moved (`runJob` may re-issue the call); a fresh wrapper
      // keeps Comlink's transfer cache away from an ever-private grid.
      const sent: TerrainGrid = { width: grid.width, height: grid.height, data: grid.data };
      return runJob(token, (api) =>
        api.terrainAnalysis(
          sent,
          params,
          water,
          deposition,
          proxyCallback(options?.onProgress),
          token,
        ),
      );
    },
    applyEdit: async (grid, seed, edit, options) => {
      const owned = privateGrids.has(grid);
      if (runsOnGenerationLane(edit)) {
        // A private grid's buffer may be out in a main-lane call: wait for it.
        await busy.get(grid)?.catch(() => undefined);
        if (grid.data.byteLength === 0) {
          throw new Error(
            'this private grid has no buffer left (an earlier kernel call failed); copy it again with privateGrid()',
          );
        }
        const token = options?.token ?? 0;
        generation.note(grid.width * grid.height);
        // Cloned, never moved (`runJob` may re-issue the call). A fresh wrapper
        // keeps Comlink's transfer cache from moving an ever-private grid.
        const sent: TerrainGrid = { width: grid.width, height: grid.height, data: grid.data };
        const reply = await runJob(token, (api) =>
          api.applyEdit(sent, seed, edit, false, proxyCallback(options?.onProgress), token),
        );
        if (reply.deposition) options?.onDeposition?.(reply.deposition);
        return adoptEditResult(owned, reply.result);
      }
      return call(async (api) => {
        const result = await passGrid(grid, (sent, transferInput) =>
          api.applyEdit(sent, seed, edit, transferInput),
        );
        return adoptEditResult(owned, result);
      });
    },
    expandPath: (request, token) => call((api) => api.expandPath(request, token)),
    colorMap: (grid, params, overlay) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) => api.colorMap(sent, params, overlay, transferInput)),
      ),
    seaLevel: (grid, sea, seed) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) => api.seaLevel(sent, sea, seed, transferInput)),
      ),
    makeLake: (grid, options) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) => api.makeLake(sent, options, transferInput)),
      ),
    makeRiver: (grid, options) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) => api.makeRiver(sent, options, transferInput)),
      ),
    waveHeights: (grid, params) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) => api.waveHeights(sent, params, transferInput)),
      ),
    shadeMap: (grid, params, treeCodes, treeParams, objects) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.shadeMap(sent, params, treeCodes, treeParams, objects, transferInput),
        ),
      ),
    treePlacement: (grid, colorMap, params, colorParams, overlay, storedCodes, wetness) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.treePlacement(
            sent,
            colorMap,
            params,
            colorParams,
            overlay,
            storedCodes,
            transferInput,
            wetness,
          ),
        ),
      ),
    treeInstances: (grid, codes, params) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.treeInstances(sent, codes, params, transferInput),
        ),
      ),
    treeExtraInstances: (grid, colorMap, codes, params, colorParams, overlay) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.treeExtraInstances(
            sent,
            colorMap,
            codes,
            params,
            colorParams,
            overlay,
            transferInput,
          ),
        ),
      ),
    treeTemplates: (params) => call((api) => api.treeTemplates(params)),
    houseInstances: (grid, objects, params) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.houseInstances(sent, objects, params, transferInput),
        ),
      ),
    houseTemplates: () => call((api) => api.houseTemplates()),
    strataPattern: () => call((api) => api.strataPattern()),
    starMap: (seed) => call((api) => api.starMap(seed)),
    cloudTable: (coverage, sharpness, edgeBrightness, rgb) =>
      call((api) => api.cloudTable(coverage, sharpness, edgeBrightness, rgb)),
    cloudPattern: (size, seed) => call((api) => api.cloudPattern(size, seed)),
    cloudNoise: (size, seed) => call((api) => api.cloudNoise(size, seed)),
    skyLuts: (atmosphere, tw, th, ms) => call((api) => api.skyLuts(atmosphere, tw, th, ms)),
    oceanTile: (params, seed) => call((api) => api.oceanTile(params, seed)),
    cloudFromLandscape: (grid, minElevation, maxElevation) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.cloudFromLandscape(sent, minElevation, maxElevation, transferInput),
        ),
      ),
    parseCld: (data) => call((api) => api.parseCld(data)),
    writeCld: (pixels) => call((api) => api.writeCld(pixels)),
    parseTextureTable: (data) => call((api) => api.parseTextureTable(data)),
    decodeTextureImage: (data, ext) => call((api) => api.decodeTextureImage(data, ext)),
    textureMips: (data, width, height) => call((api) => api.textureMips(data, width, height)),
    decodeTextureBlob: (data, slot, sectionStart) =>
      call((api) => api.decodeTextureBlob(data, slot, sectionStart)),
    exportElevations: (grid, format, options) =>
      call((api) =>
        passGrid(grid, (sent, transferInput) =>
          api.exportElevations(sent, format, options, transferInput),
        ),
      ),
    cancelGeneration: async (token) => {
      if (token === 0 || !running.has(token)) return;
      cancelled.add(token);
      generation.teardown(CANCELLED);
    },
    parseV4s: (data) =>
      call((api) => api.parseV4s(Comlink.transfer(data, [data.buffer as ArrayBuffer]))),
    writeV4s: (container) =>
      call((api) => api.writeV4s(Comlink.transfer(container, [container.buffer as ArrayBuffer]))),
    parseHeightData: (data, format) =>
      call((api) =>
        api.parseHeightData(Comlink.transfer(data, [data.buffer as ArrayBuffer]), format),
      ),
    heightGridFromValues: (values, width, height, cellX, cellY, originX, originY) =>
      call((api) =>
        api.heightGridFromValues(
          Comlink.transfer(values, [values.buffer as ArrayBuffer]),
          width,
          height,
          cellX,
          cellY,
          originX,
          originY,
        ),
      ),
    dispose: () => {
      main.teardown('kernel disposed');
      generation.teardown('kernel disposed');
    },
  };
}
