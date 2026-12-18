/**
 * Counts WebGL context losses and decides when to step the quality tier down.
 *
 * Android loses contexts far more often than a desktop (backgrounding, GPU
 * memory pressure, driver resets). One loss is routine; two within
 * {@link LOSS_WINDOW_MS} mean the device cannot hold the current tier, so the
 * tracker asks for one step down. The step-down count is session state: the
 * owner persists it (sessionStorage) and feeds it to `deviceTier`.
 *
 * Pure and clock-injected, so it is unit-tested without a GPU.
 */

/** Two losses within this window step the tier down once (five minutes). */
export const LOSS_WINDOW_MS = 5 * 60 * 1000;

export interface LossOutcome {
  /** Total losses this session, this one included. */
  count: number;
  /** True when this loss is the second inside the window. */
  stepDown: boolean;
}

export class LossTracker {
  private times: number[] = [];
  private total = 0;

  /** Losses recorded so far. */
  get count(): number {
    return this.total;
  }

  /**
   * Record a loss at `now` (ms). A step-down consumes the two losses that
   * triggered it, so a third loss does not step down again on its own: it
   * needs another within the window.
   */
  recordLoss(now: number): LossOutcome {
    this.total += 1;
    this.times = this.times.filter((time) => now - time <= LOSS_WINDOW_MS);
    this.times.push(now);
    if (this.times.length >= 2) {
      this.times = [];
      return { count: this.total, stepDown: true };
    }
    return { count: this.total, stepDown: false };
  }

  reset(): void {
    this.times = [];
    this.total = 0;
  }
}
