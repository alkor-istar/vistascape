/**
 * Session glue for the scene: autosave, the "restore last session" prompt, the
 * bundled startup scene, and the Manual/Auto placement prompt.
 *
 * Mounted once by `App`; it renders only dialogs, never layout.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from 'react95';
import styled from 'styled-components';

import { recoveredFromAbnormalExit } from '@/app/sessionExit';
import { isTestMode } from '@/app/testMode';
import { Dialog } from '@/app/ui';
import { pushToast } from '@/app/ui/toasts';
import {
  clearAutosave,
  clearRestorePromptPreference,
  flushAutosave,
  installAutosave,
  loadAutosave,
  type AutosaveRecord,
  loadAutosaveRecordForSweep,
  loadUnreadableAutosaveForSweep,
  loadRestorePromptDisabled,
  shouldOfferRestore,
  setRestorePromptDisabled,
  UNREADABLE_AUTOSAVE_KEY,
} from '@/io/autosave';
import { sceneBlobStore } from '@/io/blobStore';
import { subscribeLongJobs } from '@/kernel/jobEvents';
import { sweepStaleOpfsExports } from '@/io/opfsSink';
import { createBlobSweeper, holdSessionLock, type BlobSweeper } from '@/io/blobSweep';
import {
  cancelLandscapePlacement,
  useLandscapePlacementRequest,
} from '@/screens/topo/manualPlacement';
import { useSceneStore } from '@/scene/store';

import {
  installLaunchQueue,
  readSharedFile,
  sharedErrorText,
  takeSharedRequest,
  type SharedRequest,
} from './sharedOpen';
import type { SceneFileApi } from './useSceneFile';

const Text = styled.p`
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
`;

/**
 * The manual-placement hint: a non-modal bar, because the topo map has to
 * stay clickable while the picker waits. It also gives the user a Cancel
 * affordance when the map is swapped out of view.
 */
const PlacementHint = styled.div`
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  font-size: 12px;
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  border: 1px solid ${({ theme }) => theme.borderDark};
  box-shadow: 2px 2px 0 rgba(0, 0, 0, 0.35);
`;

/**
 * The "restore prompt is off" notice: a non-modal reminder with the only
 * control that turns the preference back on. It appears whenever the stored
 * flag suppresses the prompt, so the choice is reversible on a later visit.
 */
const PromptOffNotice = styled(PlacementHint)`
  top: auto;
  bottom: 28px;
  left: auto;
  right: 10px;
  transform: none;
`;

export interface SceneSessionProps {
  file: SceneFileApi;
  /** Status-bar message sink. */
  onMessage: (message: string) => void;
  /**
   * True once File ▸ Exit closed the session. The autosave is torn down
   * and the record deleted; Reopen sets it back to false and re-arms autosave.
   */
  closed?: boolean;
}

/**
 * Autosave + restore prompt + startup scene.
 *
 * Startup order: an autosaved session wins and is offered for
 * restore; otherwise the bundled startup scene (`public/scenes/startup.vscape`)
 * is loaded. A "Discard forever" preference skips the offer and behaves
 * like the no-record case. A production build starts from the compiled-in
 * default document.
 */
export function SceneSession({ file, onMessage, closed = false }: SceneSessionProps) {
  const store = useSceneStore;
  const [restorable, setRestorable] = useState<{ savedAt: number; fileName: string | null } | null>(
    null,
  );
  /** Mirrors the stored "Discard forever" flag; also drives the off notice. */
  const [restorePromptOff, setRestorePromptOff] = useState(false);
  const landscapePlacement = useLandscapePlacementRequest();
  /** Dialogs and notices belong to the open session; the closed screen owns the page. */
  const open = !closed;

  // The parity harness drives its own scenes: no autosave, no restore prompt
  // and no startup scene, which would otherwise race the case script.
  const testMode = isTestMode();

  /**
   * Blob sweep gate: only once the startup decision is made
   * (the restore prompt answered or never offered), and never while a load,
   * a placement or a dialog that holds unreferenced blobs is open.
   */
  const [sessionReady, setSessionReady] = useState(false);
  const sweepOpen =
    sessionReady &&
    open &&
    restorable === null &&
    !file.busy &&
    file.placement == null &&
    file.binaryElevation == null &&
    !landscapePlacement;
  /** `sweepOpen` as of the last commit, for the sweeper's own checks. */
  const sweepGate = useRef(false);
  const sweeper = useRef<BlobSweeper | null>(null);
  const markSessionReady = () => setSessionReady(true);

  // Mark-and-sweep of unreferenced blobs: roots are the live document, the
  // undo/redo history and the persisted autosave record. Requested after each
  // successful autosave write and once the startup decision is made.
  useEffect(() => {
    if (testMode || closed) return;
    const releaseLock = holdSessionLock();
    const instance = createBlobSweeper({
      store: sceneBlobStore,
      canSweep: () => sweepGate.current,
      roots: () => {
        const state = store.getState();
        return [state.document, state.past, state.future];
      },
      // The record kept aside after a failed migration is a root too, so its
      // blobs survive until the user can deal with it.
      persistedRoots: async () => [
        await loadAutosaveRecordForSweep(),
        await loadUnreadableAutosaveForSweep(),
      ],
    });
    sweeper.current = instance;
    return () => {
      instance.dispose();
      if (sweeper.current === instance) sweeper.current = null;
      releaseLock();
    };
  }, [store, testMode, closed]);

  // Each time the gate opens (startup decided, a load or placement finished)
  // ask for a sweep; the sweeper throttles these to one a minute.
  // (Declared after the sweeper effect so a re-created sweeper gets the request.)
  useEffect(() => {
    sweepGate.current = sweepOpen;
    if (sweepOpen) sweeper.current?.request();
  }, [sweepOpen]);

  /**
   * True when the stored autosave could not be migrated *and* could not be
   * kept aside: autosaving would overwrite the only copy, so it stays off for
   * this page.
   */
  const [autosaveHeld, setAutosaveHeld] = useState(false);

  // Autosave every change (debounced 2 s). A closed session stops autosaving:
  // the record is cleared below, and nothing may write it back until Reopen.
  // A failed write is announced once (an error toast persists) until a later
  // write succeeds; the next change retries it.
  useEffect(() => {
    if (testMode || closed || autosaveHeld) return;
    let failing = false;
    return installAutosave(store, {
      onSaved: () => {
        failing = false;
        sweeper.current?.request();
      },
      onError: (error) => {
        if (failing) return;
        failing = true;
        pushToast({
          tone: 'error',
          message: 'Autosave failed: the latest changes are not stored in this browser',
          detail: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }, [store, testMode, closed, autosaveHeld]);

  // A long job (generation, erosion, a final render or an export) is where a
  // phone is most likely to freeze or kill the page: write the document first.
  useEffect(() => {
    if (testMode || closed || autosaveHeld) return;
    return subscribeLongJobs(flushAutosave);
  }, [testMode, closed, autosaveHeld]);

  // File ▸ Exit clears the autosave, so a later visit does not reopen the
  // abandoned scene. This effect runs on the same commit as the autosave
  // teardown above; React runs effect cleanups before effect bodies, and the
  // teardown's flush issues its IndexedDB write first, so the delete is queued
  // after it and the record does not survive the exit.
  useEffect(() => {
    if (!closed) return;
    void clearAutosave().catch(() => undefined);
  }, [closed]);

  /**
   * The stored autosave exists but no longer migrates: say so instead of
   * treating it as absent, and never let the next autosave overwrite it
   * unannounced — it was copied aside, or (when that failed too) autosave is
   * held off for this page.
   */
  function reportUnreadable(error: unknown, keptAside: boolean) {
    if (!keptAside) setAutosaveHeld(true);
    pushToast({
      tone: 'error',
      message: keptAside
        ? `The autosaved session could not be read; it was kept aside (${UNREADABLE_AUTOSAVE_KEY}) and a new autosave starts`
        : 'The autosaved session could not be read; autosave is off for this page so it is not overwritten',
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // Offer the last session, or load the bundled startup scene. A stored
  // "Discard forever" flag skips the offer (the record is left alone) and goes
  // straight to the startup scene, so opting out behaves like a fresh install.
  const { loadStartupScene, openSharedFile } = file;

  /**
   * A file shared into the app (`?shared=<id>`): open it once the startup
   * decision is made. The restore prompt is skipped for it (a restorable
   * session is restored first, silently), so the shared file is never hidden
   * behind the prompt and the usual unsaved-changes question guards any
   * unsaved edits the restored session carries.
   */
  async function openShared(request: SharedRequest, hasRecord: boolean) {
    if (request.kind === 'error') {
      pushToast({
        tone: 'error',
        message: 'Cannot open the shared file',
        detail: sharedErrorText(request.reason),
      });
      return;
    }
    // No session to continue: begin from the startup scene, so a shared file
    // that fails to open leaves a usable scene behind.
    if (!hasRecord) await loadStartupScene();
    try {
      const opened = await readSharedFile(request.id);
      if (!opened) {
        pushToast({
          tone: 'error',
          message: 'Cannot open the shared file',
          detail: 'It is no longer available. Share it again.',
        });
        return;
      }
      await openSharedFile(opened);
    } catch (error) {
      pushToast({
        tone: 'error',
        message: 'Cannot open the shared file',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  useEffect(() => {
    if (testMode) return;
    let cancelled = false;
    void (async () => {
      const record = await loadAutosave({ onUnreadable: reportUnreadable });
      const promptDisabled = await loadRestorePromptDisabled();
      if (cancelled) return;
      if (promptDisabled) setRestorePromptOff(true);
      const shared = takeSharedRequest();
      if (shared) {
        if (record && shouldOfferRestore(record, promptDisabled)) {
          restoreRecord(record, 'Restored your last session before opening the shared file.');
        }
        markSessionReady();
        await openShared(shared, record !== null);
        return;
      }
      if (record && shouldOfferRestore(record, promptDisabled)) {
        // The browser discarded or killed the previous page (Android under
        // memory pressure): the user did not leave, so do not ask. Restore
        // the autosave and say so.
        if (recoveredFromAbnormalExit()) {
          restoreRecord(record, 'Restored your session after the browser reclaimed this page.');
          markSessionReady();
          return;
        }
        setRestorable({ savedAt: record.savedAt, fileName: record.fileName });
        return;
      }
      if (cancelled) return;
      markSessionReady();
      // First run (no autosave record): start from the bundled startup scene.
      // A record the "discard forever" preference skips is left alone — loading
      // a scene would autosave over it — so the placeholder stays until an edit.
      if (!record) void loadStartupScene();
    })();
    return () => {
      cancelled = true;
    };
    // The startup decision is made once per page; `restoreRecord` only reads the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testMode, loadStartupScene]);

  // Installed file handlers (desktop Chrome): launched files open like shared
  // ones, once the startup decision is made.
  useEffect(() => {
    if (testMode || closed || !sessionReady) return;
    installLaunchQueue((opened) => void openSharedFile(opened));
  }, [testMode, closed, sessionReady, openSharedFile]);

  // Exports a killed page left in OPFS are removed.
  useEffect(() => {
    if (!testMode) void sweepStaleOpfsExports();
  }, [testMode]);

  useEffect(() => {
    if (file.message) onMessage(file.message);
  }, [file.message, onMessage]);

  useEffect(() => {
    if (file.error) onMessage(file.error);
  }, [file.error, onMessage]);

  /** Put an autosave record into the store; `toast` replaces the status line. */
  function restoreRecord(record: AutosaveRecord, toast?: string) {
    store.getState().replaceDocument(record.document, record.fileName);
    // `replaceDocument` marks the restored revision saved. An autosave with
    // unsaved edits keeps its dirty flag; a clean one (an opened or saved file
    // that was never edited) restores clean, so Open/New/Exit do not ask about
    // changes that do not exist. Records from before the flag restore dirty.
    if (record.dirty !== false) store.setState({ savedRevision: -1 });
    const message = `Restored the session autosaved at ${new Date(record.savedAt).toLocaleTimeString()}`;
    if (toast) {
      pushToast({ tone: 'info', message: toast, detail: message });
    }
    onMessage(message);
  }

  const restore = async () => {
    const record = await loadAutosave({ onUnreadable: reportUnreadable });
    setRestorable(null);
    markSessionReady();
    if (!record) return;
    restoreRecord(record);
  };

  /**
   * Escape / ✕ / an overlay click only dismisses the prompt: the record stays
   * and is offered again on the next load (until an edit in this session
   * autosaves over it). Only the explicit Discard buttons delete it. Nothing
   * is loaded here — a startup scene would autosave over the record by itself.
   */
  const dismiss = () => {
    setRestorable(null);
    markSessionReady();
  };

  const discard = async () => {
    await clearAutosave();
    setRestorable(null);
    markSessionReady();
    // The record is gone: behaves like a fresh install, so the bundled
    // startup scene opens (and autosaves over nothing).
    void loadStartupScene();
  };

  /**
   * "Discard forever": discard the record and store the preference, so
   * the prompt is not offered on later visits. The notice that appears next
   * carries the preference's only undo. Like Discard, the startup scene opens.
   */
  const discardForever = async () => {
    await clearAutosave();
    await setRestorePromptDisabled(true);
    setRestorable(null);
    setRestorePromptOff(true);
    markSessionReady();
    void loadStartupScene();
    onMessage('Discarded the autosaved session; the restore prompt is now off.');
  };

  const turnRestorePromptBackOn = async () => {
    await clearRestorePromptPreference();
    setRestorePromptOff(false);
    onMessage('The restore prompt is back on: the next autosaved session will be offered.');
  };

  return (
    <>
      <Dialog
        open={open && restorable !== null}
        title="Restore last session?"
        onClose={dismiss}
        footer={
          <>
            <Button onClick={() => void discard()}>Discard</Button>
            <Button onClick={() => void discardForever()}>Discard forever</Button>
            <Button primary onClick={() => void restore()}>
              Restore
            </Button>
          </>
        }
      >
        <Text>
          A scene was autosaved {restorable ? new Date(restorable.savedAt).toLocaleString() : ''}
          {restorable?.fileName ? ` (${restorable.fileName})` : ''}.
        </Text>
        <Text>
          Restore it, or discard it and start from the startup scene. Closing this prompt keeps the
          autosave for the next visit until you edit the scene. Discard forever also stops offering
          to restore on later visits.
        </Text>
      </Dialog>

      {open && restorePromptOff ? (
        <PromptOffNotice data-testid="restore-prompt-off">
          <span>
            Restore prompt is off: a new autosave won&apos;t be offered on the next visit.
          </span>
          <Button onClick={() => void turnRestorePromptBackOn()}>Turn it back on</Button>
        </PromptOffNotice>
      ) : null}

      <Dialog
        open={open && file.placement !== null}
        title="Choose placement mode"
        // Esc / ✕ / an overlay click cancels the load; only Auto/Manual proceed.
        onClose={() => file.resolvePlacement(null)}
        footer={
          <>
            <Button onClick={() => file.resolvePlacement('manual')}>Manual</Button>
            <Button primary onClick={() => file.resolvePlacement('auto')}>
              Auto
            </Button>
          </>
        }
      >
        <Text>
          {file.placement?.fileName} is {file.placement?.fileGrid.join(' × ')} samples, smaller than
          the current {file.placement?.currentGrid.join(' × ')} grid.
        </Text>
        <Text>
          Auto places it by its map origin (the renderer's default check; it aborts when the
          landscape falls outside the current region). Manual lets you click its corner on the
          topographic map — click the tile, the landscape lands with its south-west corner there.
        </Text>
      </Dialog>

      {open && landscapePlacement ? (
        <PlacementHint data-testid="placement-hint">
          <span>
            Click the topo map to place {landscapePlacement.fileName} — Esc or Cancel aborts the
            load.
          </span>
          <Button onClick={() => cancelLandscapePlacement()}>Cancel</Button>
        </PlacementHint>
      ) : null}
    </>
  );
}
