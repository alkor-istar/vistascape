/**
 * The `.SCR` image-save hooks (F9).
 *
 * The renderer's `SaveTarga24`/`SaveTarga`, `SaveBMP24`/`SaveBMP` and
 * `SaveJPG24`/`SaveJPG` write the **last rendered image** to the path the
 * script names (`script-commands.md`). VistaScape keeps that
 * contract: the hook encodes the run's last `RenderedFrame` with the new
 * 24-bit BMP/Targa writers or the browser's JPEG encoder, and hands the bytes
 * to the caller's writer (a download, or the run's picked output folder).
 *
 * `SavePCX` stays out of scope (8-bit palette output, port-plan §8.3) and keeps
 * its warning from the interpreter. Older scripts frequently call
 * `Render` followed by `SaveTarga24`, so the six implemented names are the
 * useful ones.
 */
import type { ScriptContext, ScriptHook } from '@/scene/script/interpreter';
import type { RenderedFrame } from '@/render/final';
import { dataUrlBytes, dataUrlToRgba, pngDataUrlToJpeg } from '@/render/final';
import { extensionOf, withExtension } from '@/io/fileAccess';
import { encodeBmp24, encodeTga24 } from '@/io/imageEncode';

/** The image writers a script can call. */
export type ScriptImageFormat = 'tga' | 'bmp' | 'jpg' | 'png';

/** File extension per script image format. */
export const SCRIPT_IMAGE_EXTENSION: Readonly<Record<ScriptImageFormat, string>> = {
  tga: '.tga',
  bmp: '.bmp',
  jpg: '.jpg',
  png: '.png',
};

/** What the Save* hooks need from the run. */
export interface SaveImageDeps {
  /** The frame the last Render/frame line produced, or null before one. */
  lastFrame: () => RenderedFrame | null;
  /** The scene's sticky `targa_rle` (0/1; type 2 vs type 10). */
  targaRle: () => boolean;
  /** The scene's `jpeg_quality` (1–100). */
  jpegQuality: () => number;
  /** Store the encoded file (`context.path`'s name). */
  write: (name: string, bytes: Uint8Array, description: string) => Promise<void>;
}

/** The format a command spelling saves. */
const COMMAND_FORMAT: Readonly<Record<string, ScriptImageFormat>> = {
  SaveTarga24: 'tga',
  SaveTarga: 'tga',
  SaveBMP24: 'bmp',
  SaveBMP: 'bmp',
  SaveJPG24: 'jpg',
  SaveJPG: 'jpg',
};

/** Descriptions for the save path / status line. */
const FORMAT_DESCRIPTION: Readonly<Record<ScriptImageFormat, string>> = {
  tga: 'Targa image',
  bmp: 'Windows BMP image',
  jpg: 'JPEG image',
  png: 'PNG image',
};

/**
 * The file name a Save* command writes: the script path's base name, with the
 * format's extension (the renderer writes the path verbatim; a browser cannot
 * create directories from a download, so the path's folders are dropped).
 */
export function savedFrameName(path: string | undefined, format: ScriptImageFormat): string {
  const raw = (path ?? '').split(/[\\/]/).pop() ?? '';
  const stem = raw.length > 0 ? raw : 'image';
  const extension = SCRIPT_IMAGE_EXTENSION[format];
  return extensionOf(stem) === extension ? stem : withExtension(stem, extension);
}

/**
 * Encode one frame in a script image format. TGA/BMP use the frame's RGBA
 * rows when the producer supplied them (a final render, or a scripted
 * `LoadTarga24`/`LoadBMP24` through the kernel decoder), otherwise they decode
 * the PNG data URL (a browser-decoded Image ▸ Load picture has no rows); JPEG
 * goes through the browser's encoder at the scene's quality.
 */
export async function encodeScriptImage(
  frame: RenderedFrame,
  format: ScriptImageFormat,
  options: { targaRle: boolean; jpegQuality: number },
): Promise<Uint8Array> {
  if (format === 'png') return dataUrlBytes(frame.dataUrl);
  if (format === 'jpg') {
    const jpeg = await pngDataUrlToJpeg(frame.dataUrl, options.jpegQuality);
    return dataUrlBytes(jpeg);
  }
  const rgba =
    frame.rgba && frame.rgba.length === frame.width * frame.height * 4
      ? frame.rgba
      : (await dataUrlToRgba(frame.dataUrl)).rgba;
  const image = { width: frame.width, height: frame.height, rgba };
  return format === 'bmp' ? encodeBmp24(image) : encodeTga24(image, { rle: options.targaRle });
}

/** One save action: encode the last frame and write it under the script's name. */
function saveHook(format: ScriptImageFormat, deps: SaveImageDeps): ScriptHook {
  return async (args, context: ScriptContext) => {
    const command = context.command;
    const frame = deps.lastFrame();
    if (!frame) {
      context.report('warning', `${command}: no rendered image yet — add Render before ${command}`);
      return;
    }
    const name = savedFrameName(context.path || args[0], format);
    const bytes = await encodeScriptImage(frame, format, {
      targaRle: deps.targaRle(),
      jpegQuality: deps.jpegQuality(),
    });
    await deps.write(name, bytes, FORMAT_DESCRIPTION[format]);
    context.report(
      'info',
      `${command}: saved ${name} (${bytes.byteLength.toLocaleString()} bytes)`,
    );
  };
}

/** The six Save* hooks, keyed by every spelling the dispatcher accepts. */
export function createSaveImageHooks(deps: SaveImageDeps): Record<string, ScriptHook> {
  const hooks: Record<string, ScriptHook> = {};
  for (const [command, format] of Object.entries(COMMAND_FORMAT)) {
    hooks[command] = saveHook(format, deps);
  }
  return hooks;
}
