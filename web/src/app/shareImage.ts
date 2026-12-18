/**
 * Share a rendered picture (PNG) through the OS share sheet. Offered only where
 * `navigator.share` accepts files; saving keeps using download/anchor. The tap
 * on the Image window's Share button or on the render-finished toast supplies
 * the transient activation the share sheet needs.
 */
import { pushToast } from '@/app/ui/toasts';
import { dataUrlBytes } from '@/io/frameBytes';
import { canShareImages, shareFile } from '@/io/share';
import { useSceneStore } from '@/scene/store';

function renderFile(dataUrl: string): File {
  const base = (useSceneStore.getState().fileName ?? 'render').replace(/\.[^./\\]+$/, '');
  const bytes = dataUrlBytes(dataUrl);
  return new File([bytes as unknown as BlobPart], `${base || 'render'}.png`, {
    type: 'image/png',
  });
}

/** Share the picture; failures other than a dismissed sheet become a toast. */
export async function shareRender(dataUrl: string): Promise<void> {
  try {
    await shareFile(renderFile(dataUrl));
  } catch (error) {
    pushToast({
      tone: 'error',
      message: 'Share failed',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

/** True when the Share button should be shown. */
export function canShareRender(): boolean {
  return canShareImages();
}

/** Toast fields for a finished render: the Share action when sharing works. */
export function renderShareAction(
  dataUrl: string,
): { action: { label: string; onClick: () => void } } | Record<string, never> {
  if (!canShareImages()) return {};
  return { action: { label: 'Share', onClick: () => void shareRender(dataUrl) } };
}
