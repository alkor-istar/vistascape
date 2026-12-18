/**
 * Hand a finished, disk-backed export (an OPFS file) to the user.
 *
 * The run that produced it ended long after the tap that started it, so the
 * browser will not open a share sheet on its own. A sticky toast carries a
 * Share (or Save) button instead: the tap on it is the activation the share
 * sheet needs. The OPFS file is deleted after a successful hand-off; a
 * download keeps it for a while (the browser reads it lazily) and the startup
 * sweep removes whatever is left.
 */
import { pushToast } from '@/app/ui/toasts';
import { downloadBlob } from '@/io/fileAccess';
import { canShareFile, shareFile } from '@/io/share';

/** How long a downloaded file stays in OPFS before it is deleted. */
export const DOWNLOAD_KEEP_MS = 10 * 60 * 1000;

export interface HandoffRequest {
  file: File;
  /** Delete the backing storage; called after a successful hand-off. */
  remove: () => Promise<void>;
  /** The toast line, for example `Rendered 120 frames`. */
  message: string;
  detail?: string;
}

function save(request: HandoffRequest): void {
  downloadBlob(request.file.name, request.file);
  setTimeout(() => void request.remove(), DOWNLOAD_KEEP_MS);
  pushToast({ tone: 'success', message: `Saved ${request.file.name}` });
}

/** Show the toast with the Share (or, without file sharing, Save) button. */
export function offerHandoff(request: HandoffRequest, allowShare = true): void {
  const sharing = allowShare && canShareFile(request.file);
  pushToast({
    tone: 'success',
    sticky: true,
    message: request.message,
    ...(request.detail ? { detail: request.detail } : {}),
    action: {
      label: sharing ? 'Share' : 'Save',
      onClick: () => {
        if (!sharing) {
          save(request);
          return;
        }
        void shareFile(request.file).then(
          (result) => {
            if (result === 'shared') void request.remove();
            // A dismissed sheet: offer the plain download instead.
            else offerHandoff(request, false);
          },
          // The share failed (no activation, a refused type): download.
          () => offerHandoff(request, false),
        );
      },
    },
  });
}
