/**
 * The preview suspension: while an animation export runs, the viewport
 * preview must not draw.
 *
 * The animation frame loop (render/animationLoop.ts) renders every frame
 * through the viewport's final-render hook, which is the same WebGL2 context
 * the live preview uses. The preview is render-on-demand and keeps its rAF
 * loop ticking; between two final frames an ordinary change — the wave phase
 * the run advances after each frame (rule 5), the colour/shade maps the
 * derivation override rebuilds, a scene push — would otherwise schedule a
 * preview frame that competes with the export for the GPU and the canvas.
 *
 * So the run suspends the preview for its whole length: this module is the
 * transient flag, and `bindPreviewSuspension` is the seam the viewport closes
 * over its own loop. Suspension *stops* the loop rather than letting it tick
 * and skip the draw, so a suspended preview costs no `requestAnimationFrame`
 * churn at all; clearing it invalidates the preview and starts the loop again,
 * which draws exactly the one frame that catches up with the current document
 * and camera (the run clears its camera override in the same `finally`, so the
 * catch-up shows the document's own camera).
 *
 * What is *not* suspended: the final-render path itself. The export's frames
 * go through the render hook (`app/renderHook.ts`), which calls
 * `Preview.syncScene` and the renderer directly; only the interactive loop is
 * gated. A still `Render` therefore behaves the same inside or outside a run.
 *
 * Owners are tokens, like `setColorMapsOverride` in `scene/colorMaps.ts`: an
 * animation run holds one for its length and releases it in its `finally`
 * (finish, cancel and error alike). A run may overlap the previous one's
 * teardown (the Animation screen cancels and restarts), so owners accumulate
 * in a set and only the last release resumes the preview; releasing a token
 * that was never suspended is a no-op. Nothing here is saved or undoable.
 */

/** The part of the viewport's preview loop the suspension drives. */
export interface SuspendedPreviewLoop {
  /** Stop drawing: cancel the pending rAF and draw nothing more. */
  stop(): void;
  /** Resume the rAF loop (a no-op while it is already running). */
  start(): void;
  /** Mark the preview dirty, so resuming draws one catch-up frame. */
  invalidate(): void;
}

/**
 * The page-visibility owner. While the tab or app is hidden (Android freezes
 * and kills background pages) the preview draws nothing and builds no detail
 * mesh; it owns a token like an animation run does, so a run that is in
 * progress when the page returns stays suspended until it finishes.
 */
export const VISIBILITY_OWNER: object = Object.freeze({ name: 'visibility' });

/** True while the page is hidden (nothing animates or builds in the background). */
export function isPageHidden(
  doc: Pick<Document, 'visibilityState'> | undefined = globalThis.document,
): boolean {
  return doc?.visibilityState === 'hidden';
}

/**
 * Follow the page's visibility: `suspendPreview(VISIBILITY_OWNER)` on hidden,
 * `resumePreview` on visible (the next frame is the catch-up frame). Returns
 * the unbind, which also releases the token.
 */
export function bindPageVisibility(
  doc: (Pick<Document, 'visibilityState'> & EventTarget) | undefined = globalThis.document,
): () => void {
  if (!doc) return () => undefined;
  const apply = (): void => {
    if (isPageHidden(doc)) suspendPreview(VISIBILITY_OWNER);
    else resumePreview(VISIBILITY_OWNER);
  };
  apply();
  doc.addEventListener('visibilitychange', apply);
  return () => {
    doc.removeEventListener('visibilitychange', apply);
    resumePreview(VISIBILITY_OWNER);
  };
}

/** The runs currently suspending the preview (normally zero or one). */
const owners = new Set<object>();
const listeners = new Set<() => void>();

/** True while no preview frame may be drawn. */
export function isPreviewSuspended(): boolean {
  return owners.size > 0;
}

/**
 * Suspend the preview on behalf of `owner` (the animation run). Idempotent —
 * a second call with the same token changes nothing and notifies nobody.
 */
export function suspendPreview(owner: object): void {
  if (owners.has(owner)) return;
  const wasSuspended = owners.size > 0;
  owners.add(owner);
  if (!wasSuspended) emit();
}

/**
 * Release `owner`'s suspension. Only a token that is actually held counts, so
 * an older run's teardown cannot resume a preview a newer run just suspended;
 * the preview resumes when the last token is released.
 */
export function resumePreview(owner: object): void {
  if (!owners.delete(owner)) return;
  if (owners.size === 0) emit();
}

/** Subscribe to suspension changes (the bound loop and any UI indicator). */
export function subscribePreviewSuspension(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Drop every suspension. For a hard reset (tests, a torn-down session) where
 * the run that installed a token will never release it; a live run must use
 * `resumePreview`.
 */
export function resetPreviewSuspension(): void {
  if (owners.size === 0) return;
  owners.clear();
  emit();
}

/**
 * Drive `loop` from the suspension: bound while the preview exists, it applies
 * the current state at once (a run already in progress keeps a freshly mounted
 * preview stopped) and stops/restarts the loop on every transition. On resume
 * the loop is invalidated first, so the single frame it draws is the catch-up
 * frame. The returned function unbinds (the viewport's unmount).
 */
export function bindPreviewSuspension(loop: SuspendedPreviewLoop): () => void {
  const apply = (): void => {
    if (isPreviewSuspended()) {
      loop.stop();
      return;
    }
    loop.invalidate();
    loop.start();
  };
  apply();
  const unsubscribe = subscribePreviewSuspension(apply);
  // The page-visibility token joins the owners; the loop stops while hidden.
  const unbindVisibility = bindPageVisibility();
  return () => {
    unbindVisibility();
    unsubscribe();
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}
