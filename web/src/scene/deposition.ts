/**
 * The hydraulic erosion's **deposition map**: derived data, never stored in
 * the scene JSON (docs/architecture.md, "Erosion (hydraulic)").
 *
 * A `hydraulicErosion` edit (`kernel/src/terrain/erosion.rs`) produces, besides
 * the eroded grid, one `u8` per buffer sample — `(height+2)·(width+2)`,
 * row-major, the same layout as the grid's `Int16Array` — holding the net
 * height the cell gained, in 1/32 m units ({@link DEPOSITION_UNITS_PER_METRE},
 * saturating at 255 ≈ 8 m; 0 where the cell lost height and on the border
 * ring). The replay (`scene/terrain.ts`) receives it from the kernel and stores
 * it in a {@link DepositionCache} **under the state key of the log prefix that
 * ends with that edit** (`terrainStateHash`), next to the grid the replay cache
 * holds for the same key.
 *
 * Which map describes a landscape: the one of the **last** hydraulic edit in
 * the replayed log, as long as no later edit changes the grid's dimensions
 * ({@link depositionSourceIndex}); later brushes, smudges, thermal erosion and
 * so on keep it (the sediment is still where it was). After a resize, or when
 * the map is no longer cached, there is none, and a consumer falls back to its
 * own proxy (for example curvature × flow from the terrain analysis).
 *
 * Consumers read it from the terrain runtime: `TerrainRuntimeState.deposition`
 * / `getTerrainDeposition()` (`scene/terrainRuntime.ts`), updated with every
 * derived grid.
 */
import type { TerrainEdit } from './terrain';

/** Deposition map units per metre of net deposit (the kernel's constant). */
export const DEPOSITION_UNITS_PER_METRE = 32;

/** A deposition map, aligned with the grid it was produced for. */
export interface DepositionMap {
  /**
   * The `terrainStateHash` of the log prefix ending with the hydraulic edit
   * that produced the map: its cache key, and a stable identity for an
   * upload (equal keys, equal maps).
   */
  key: string;
  /** Working dimensions; `data` is `(height+2)·(width+2)` bytes. */
  width: number;
  height: number;
  data: Uint8Array;
}

/** Edits after which an earlier deposition map no longer lines up with the grid. */
function resizes(edit: TerrainEdit): boolean {
  return (
    edit.kind === 'enlargeAll' ||
    edit.kind === 'enlargeSection' ||
    edit.kind === 'shrink' ||
    edit.kind === 'refine'
  );
}

/**
 * The index of the edit whose deposition map describes the grid `edits`
 * produce: the last `hydraulicErosion`, unless an edit after it resizes the
 * grid. -1 when there is none.
 */
export function depositionSourceIndex(edits: readonly TerrainEdit[]): number {
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index]!;
    if (edit.kind === 'hydraulicErosion') return index;
    if (resizes(edit)) return -1;
  }
  return -1;
}

/** Net deposit in metres at a buffer sample (`row · (width+2) + col`). */
export function depositionMetres(map: DepositionMap, row: number, col: number): number {
  return (map.data[row * (map.width + 2) + col] ?? 0) / DEPOSITION_UNITS_PER_METRE;
}

/**
 * Deposition maps by state key: an in-memory LRU plus, when the browser has
 * it, IndexedDB (a database of its own, so the replay cache's grids keep their
 * schema). The replay cache owns one (`TerrainReplayCache.deposition`).
 */
export class DepositionCache {
  private readonly memory = new Map<string, DepositionMap>();
  private readonly memoryLimit: number;
  private readonly dbName: string;
  private db: Promise<IDBDatabase | null> | null = null;

  constructor(options: { memoryLimit?: number; dbName?: string } = {}) {
    this.memoryLimit = options.memoryLimit ?? 4;
    this.dbName = options.dbName ?? 'vistascape-deposition';
  }

  /** In-memory lookup. */
  peek(key: string): DepositionMap | null {
    return this.memory.get(key) ?? null;
  }

  async get(key: string): Promise<DepositionMap | null> {
    const cached = this.memory.get(key);
    if (cached) {
      // Most recently used: the LRU keeps it longest.
      this.remember(cached);
      return cached;
    }
    const db = await this.openDatabase();
    if (!db) return null;
    const stored = await readMap(db, key);
    if (stored) this.remember(stored);
    return stored;
  }

  async set(map: DepositionMap): Promise<void> {
    this.remember(map);
    const db = await this.openDatabase();
    if (db) await writeMap(db, map);
  }

  /** Drop the in-memory entries. */
  clear(): void {
    this.memory.clear();
  }

  private remember(map: DepositionMap): void {
    this.memory.delete(map.key);
    this.memory.set(map.key, map);
    while (this.memory.size > this.memoryLimit) {
      const oldest = this.memory.keys().next();
      if (oldest.done) break;
      this.memory.delete(oldest.value);
    }
  }

  private openDatabase(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    this.db = new Promise((resolve) => {
      const factory = globalThis.indexedDB;
      if (!factory) {
        resolve(null);
        return;
      }
      const request = factory.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('maps')) db.createObjectStore('maps');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    return this.db;
  }
}

function readMap(db: IDBDatabase, key: string): Promise<DepositionMap | null> {
  return new Promise((resolve) => {
    const request = db.transaction('maps', 'readonly').objectStore('maps').get(key);
    request.onsuccess = () => {
      const value = request.result as
        { width: number; height: number; data: ArrayBuffer } | undefined;
      resolve(
        value
          ? { key, width: value.width, height: value.height, data: new Uint8Array(value.data) }
          : null,
      );
    };
    request.onerror = () => resolve(null);
  });
}

function writeMap(db: IDBDatabase, map: DepositionMap): Promise<void> {
  return new Promise((resolve) => {
    const data = map.data.slice().buffer;
    const request = db
      .transaction('maps', 'readwrite')
      .objectStore('maps')
      .put({ width: map.width, height: map.height, data }, map.key);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
  });
}
