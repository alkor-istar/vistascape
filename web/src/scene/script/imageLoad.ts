/**
 * `LoadTarga24`/`LoadTarga`, `LoadBMP24`/`LoadBMP`, `LoadJPG24`/`LoadJPG` (F10):
 * the renderer's picture *loaders*, the counterparts of the F9 `Save*` hooks.
 *
 * The renderer reads the file into its image buffer — the same buffer
 * `Render` fills and `SaveTarga24`/`SaveBMP24`/`SaveJPG` write — and changes no
 * scene setting. VistaScape's image buffer for a script run is the run's last
 * frame (`useSceneFile`'s `lastFrame`), so a `LoadTarga24 pic.tga` followed by
 * `SaveBMP24 out.bmp` converts the picture, exactly like the renderer, while
 * the live Image window (which scripts do not raise, as `Render` does not
 * either) stays where it is.
 *
 * PNG is accepted along with the renderer's Targa/BMP/JPEG names: decoders are
 * shared with Image ▸ Load (`io/imageFile.ts`), which takes PNG too.
 */
import type { LoadedImage } from '@/io/imageFile';
import type { RenderedFrame } from '@/render/final';

import type { ScriptFileReader } from './files';
import type { ScriptHook } from './interpreter';

/** What the load hooks need from their host. */
export interface LoadImageDeps {
  /** Read the script's path (the install route or the picker fallback). */
  read: ScriptFileReader;
  /** Decode the bytes (Image ▸ Load's decoder). */
  decode: (name: string, bytes: Uint8Array) => Promise<LoadedImage>;
  /** Store the decoded picture as the run's image buffer. */
  setImage: (frame: RenderedFrame) => void;
}

/** Picker hints per command: the renderer's picker filters. */
const COMMANDS: Readonly<Record<string, { accept: string; description: string }>> = {
  LoadTarga24: { accept: '.tga', description: 'Targa image' },
  LoadTarga: { accept: '.tga', description: 'Targa image' },
  LoadBMP24: { accept: '.bmp', description: 'Windows BMP image' },
  LoadBMP: { accept: '.bmp', description: 'Windows BMP image' },
  LoadJPG24: { accept: '.jpg,.jpeg', description: 'JPEG image' },
  LoadJPG: { accept: '.jpg,.jpeg', description: 'JPEG image' },
};

/** The six load hooks, keyed by every spelling the dispatcher accepts. */
export function createLoadImageHooks(deps: LoadImageDeps): Record<string, ScriptHook> {
  const hooks: Record<string, ScriptHook> = {};
  for (const [command, hint] of Object.entries(COMMANDS)) {
    hooks[command] = async (args, context) => {
      const file = await deps.read({
        path: context.path || args[0] || '',
        command,
        accept: hint.accept,
        description: hint.description,
        report: context.report,
      });
      const loaded = await deps.decode(file.name, file.bytes);
      deps.setImage({
        width: loaded.width,
        height: loaded.height,
        dataUrl: loaded.dataUrl,
        // The kernel decoders hand over pixels, so a later Save* writes them
        // without decoding the PNG again.
        ...(loaded.rgba ? { rgba: loaded.rgba } : {}),
      });
      context.report(
        'info',
        `${command}: ${file.name}: ${loaded.width} × ${loaded.height} image buffer`,
      );
    };
  }
  return hooks;
}
