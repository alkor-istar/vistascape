/**
 * The ZIP destination for a frame sequence when there is no folder picker
 * (script `-o` output, the render queue): a streaming archive in OPFS that is
 * shared or downloaded from a toast, or the in-memory archive where OPFS
 * writing is unavailable.
 */
import { offerHandoff } from '@/app/exportHandoff';
import { openOpfsSink, supportsOpfsSink } from '@/io/opfsSink';
import { createZipFrameOutput, type ScriptFrameOutput } from '@/io/scriptOutput';

export async function createFallbackZipOutput(zipName: string): Promise<ScriptFrameOutput> {
  if (supportsOpfsSink()) {
    try {
      const sink = await openOpfsSink(zipName);
      return createZipFrameOutput(zipName, {
        sink,
        deliver: (file, frames) => {
          const noun = `${frames} frame${frames === 1 ? '' : 's'}`;
          offerHandoff({
            file,
            remove: () => sink.remove(),
            message: `${zipName} is ready`,
            detail: noun,
          });
          return `Rendered ${noun} to ${zipName}; use Share or Save in the notification`;
        },
      });
    } catch {
      // OPFS refused (private mode, quota): the in-memory archive still works.
    }
  }
  return createZipFrameOutput(zipName);
}
