/**
 * `.SCR` interpreter: runs a parsed script against the scene store.
 *
 * Setters write the document directly; actions go through the host's hooks, so
 * a feature fills a hook instead of touching this file. Errors behave like
 * the renderer: an unknown command or a bad frame line is reported and the
 * script continues (the renderer's "Script error" dialog defaults to
 * *Continue*), while `Stop`/`Exit` end it.
 *
 * Path arguments are single words — the renderer reads them with `sscanf("%s")`
 * and does not support quoting, so a path with spaces cannot be used. The
 * the render fixtures case scripts are written for the reference runner, which
 * rewrites such paths; a parity runner must do the same (or pass a path map).
 */
import type { RenderedFrame } from '@/render/final';

import { applyHeadingPitch } from '../derived';
import type { SceneDocument } from '../document';
import type { SceneStoreState } from '../store';

import { expandPlaceholders, parseScript } from './parser';
import { genericSetter, hookFor, lookupCommand, setterFor } from './commands';

/** What a hook receives. */
export interface ScriptContext {
  line: number;
  /** Canonical command spelling. */
  command: string;
  /** The raw arguments. */
  args: string[];
  /** The first argument with `{install}`/`{scenes}`/`{job}` expanded. */
  path: string;
  /** Report a message to the run log. */
  report: (level: ScriptMessageLevel, text: string) => void;
  /**
   * Stop the run after this command, like `Stop`: the loop breaks before the
   * next line and `stopped` is set. The UI's Stop answer to `Pause` ends a run
   * this way (F10).
   */
  stop: () => void;
}

export type ScriptMessageLevel = 'info' | 'warning' | 'error';

export interface ScriptMessage {
  line: number;
  command: string;
  level: ScriptMessageLevel;
  text: string;
}

/** An action the host implements, keyed by canonical command name. */
export type ScriptHookResult = RenderedFrame | null | void;

export type ScriptHook = (
  args: string[],
  context: ScriptContext,
) => ScriptHookResult | Promise<ScriptHookResult>;

/** The `-t` frame types VistaScape can write (the renderer's PCX becomes PNG). */
export type ScriptFrameFormat = 'png' | 'jpg' | 'bmp' | 'tga';

/** Extension per `-t` frame type. */
export const SCRIPT_FRAME_EXTENSION: Readonly<Record<ScriptFrameFormat, string>> = {
  png: 'png',
  jpg: 'jpg',
  bmp: 'bmp',
  tga: 'tga',
};

/**
 * The command line's `-o<base>` / `-t<letter>` (script-commands.md "Command
 * line", render/animation.md rule 12). Without `base` the renderer forces
 * AutoSave off.
 */
export interface ScriptOutputOptions {
  /** Frame-name stem: `<base>00000.<ext>`, `<base>00001.<ext>`, … */
  base: string;
  /** `-t` frame type; defaults to `png` (the renderer's PCX is out of scope). */
  format?: ScriptFrameFormat;
}

export interface ScriptOptions {
  hooks?: Readonly<Record<string, ScriptHook>>;
  /** Values for `{install}`, `{scenes}` and `{job}`. */
  placeholders?: Readonly<Record<string, string>>;
  onMessage?: (message: ScriptMessage) => void;
  /** The `-o`/`-t` equivalent (`AutoSaveOn` is a no-op without it). */
  output?: ScriptOutputOptions;
  /**
   * Called for every frame AutoSave wrote, after the render succeeded.
   * `name` is the 0-based `<base>NNNNN.<ext>`; `index` is the same counter as a
   * number. The run result also lists the names (`savedFrames`).
   */
  onFrameSaved?: (frame: RenderedFrame, name: string, index: number) => void;
}

export interface ScriptRunResult {
  messages: ScriptMessage[];
  /** Command lines executed (setters, hooks and ignored commands). */
  commands: number;
  /** Frame lines rendered. */
  frames: number;
  errors: number;
  warnings: number;
  stopped: boolean;
  /** Frame names AutoSave wrote, in order (`<base>NNNNN.<ext>`, 0-based). */
  savedFrames: string[];
}

/** The store surface the interpreter needs. */
export interface ScriptTarget {
  getState(): Pick<SceneStoreState, 'update' | 'document'>;
}

const DEFAULT_PLACEHOLDERS: Readonly<Record<string, string>> = {};

/**
 * The renderer's 0-based frame name: `<base>NNNNN.<ext>` (rule 12). The base is
 * taken verbatim (the renderer writes the `-o` path as given); callers that
 * turn the name into a download sanitise it.
 */
export function scriptFrameName(
  base: string,
  index: number,
  format: ScriptFrameFormat = 'png',
): string {
  const stem = base.trim().length > 0 ? base.trim() : 'animation';
  return `${stem}${String(Math.max(0, Math.trunc(index))).padStart(5, '0')}.${SCRIPT_FRAME_EXTENSION[format]}`;
}

/** A hook's return value when it is a finished render (not `void`/null). */
function isRenderedFrame(value: unknown): value is RenderedFrame {
  if (!value || typeof value !== 'object') return false;
  const frame = value as Partial<RenderedFrame>;
  return (
    typeof frame.dataUrl === 'string' &&
    typeof frame.width === 'number' &&
    typeof frame.height === 'number'
  );
}

/** Run a script against the store. Throws only when the header line is wrong. */
export async function runScript(
  text: string,
  store: ScriptTarget,
  options: ScriptOptions = {},
): Promise<ScriptRunResult> {
  const lines = parseScript(text);
  const messages: ScriptMessage[] = [];
  const result: ScriptRunResult = {
    messages,
    commands: 0,
    frames: 0,
    errors: 0,
    warnings: 0,
    stopped: false,
    savedFrames: [],
  };
  const placeholders = options.placeholders ?? DEFAULT_PLACEHOLDERS;

  // `-o<base>` / `-t<letter>` (rule 12). Without a base, AutoSave is forced
  // off exactly like the renderer, even when the script asks for it.
  const outputBase = options.output?.base.trim() ?? '';
  const outputFormat = options.output?.format ?? 'png';
  const canAutoSave = outputBase.length > 0;
  let autoSave = false;
  /** The renderer's frame counter: 0-based, advanced per saved frame. */
  let savedIndex = 0;

  const report = (line: number, command: string, level: ScriptMessageLevel, message: string) => {
    const entry: ScriptMessage = { line, command, level, text: message };
    messages.push(entry);
    if (level === 'error') result.errors += 1;
    if (level === 'warning') result.warnings += 1;
    options.onMessage?.(entry);
  };

  const applySetter = (setter: (draft: SceneDocument, args: string[]) => void, args: string[]) => {
    store.getState().update((draft) => setter(draft, args));
  };

  /** A hook's `context.stop()`: end the run before its next line. */
  const requestStop = () => {
    result.stopped = true;
  };

  /** Save a rendered frame when AutoSave and the output base are both on. */
  const maybeAutoSave = (value: unknown, context: ScriptContext): void => {
    if (!autoSave || !canAutoSave) return;
    if (!isRenderedFrame(value)) return;
    const name = scriptFrameName(outputBase, savedIndex, outputFormat);
    const index = savedIndex;
    savedIndex += 1;
    result.savedFrames.push(name);
    try {
      options.onFrameSaved?.(value, name, index);
    } catch (error) {
      context.report('error', error instanceof Error ? error.message : String(error));
    }
  };

  // A failing hook (a missing file, a parse error) is reported on its line and
  // the script goes on, like any other command error.
  const runHook = async (hook: ScriptHook, context: ScriptContext): Promise<unknown> => {
    try {
      return await hook(context.args, context);
    } catch (error) {
      context.report('error', error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };

  for (const line of lines) {
    if (result.stopped) break;
    if (line.kind === 'blank' || line.kind === 'comment') continue;

    if (line.kind === 'invalid') {
      report(line.line, '', 'error', line.reason);
      result.stopped = true;
      break;
    }

    if (line.kind === 'frame') {
      const [x, y, z, bank, heading, pitch] = line.values as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      applySetter((draft) => {
        draft.settings.camera_position = [x, y, z];
        draft.settings.bank = bank;
        // The view is built from camera → target, so the frame's heading and
        // pitch re-aim the target at the current distance (projection.md rule 2).
        Object.assign(draft.settings, applyHeadingPitch(draft.settings, { heading, pitch }));
      }, []);
      result.frames += 1;
      const renderInfo = lookupCommand('Render');
      const hook = renderInfo ? hookFor(options.hooks, renderInfo) : undefined;
      if (hook) {
        const context = contextFor(line.line, 'Render', [], placeholders, report, requestStop);
        const frame = await runHook(hook, context);
        maybeAutoSave(frame, context);
      } else {
        report(line.line, 'Render', 'warning', 'frame line: no renderer registered');
      }
      continue;
    }

    const info = lookupCommand(line.name);
    if (!info) {
      report(line.line, line.name, 'error', `unknown command ${line.name}`);
      continue;
    }
    result.commands += 1;
    const context = (): ScriptContext =>
      contextFor(line.line, info.canonical, line.args, placeholders, report, requestStop);

    // AutoSave is per-run session state, not a document setting: it is handled
    // here so the run owns the flag (`commands.ts` kind `session`).
    if (info.kind === 'session') {
      if (info.canonical === 'AutoSaveOn') {
        if (canAutoSave) {
          autoSave = true;
          report(
            line.line,
            info.canonical,
            'info',
            `frames will be saved as ${outputBase}NNNNN.${SCRIPT_FRAME_EXTENSION[outputFormat]}`,
          );
        } else {
          autoSave = false;
          // Rule 12: without `-o` the renderer forces AutoSave off.
          report(
            line.line,
            info.canonical,
            'warning',
            'no output base (-o) was given, so frame autosave stays off',
          );
        }
      } else if (info.canonical === 'AutoSaveOff') {
        autoSave = false;
      }
      continue;
    }

    if (info.kind === 'setter') {
      const setter = setterFor(line.name) ?? genericSetter(info);
      if (setter) applySetter(setter, line.args);
      else report(line.line, info.canonical, 'error', `no setter for ${info.canonical}`);
      // Some setters also need an action (LandscapeSize* resizes the grid).
      const hook = hookFor(options.hooks, info);
      if (hook) await runHook(hook, context());
      continue;
    }

    if (info.kind === 'hook') {
      const hook = hookFor(options.hooks, info);
      if (hook) {
        const hookContext = context();
        const frame = await runHook(hook, hookContext);
        // Rule 12: `Render`/`RewriteImage` autosave like a frame line.
        if (info.canonical === 'Render' || info.canonical === 'RewriteImage') {
          maybeAutoSave(frame, hookContext);
        }
      } else
        report(
          line.line,
          info.canonical,
          'warning',
          `${info.canonical}: ${info.reason ?? 'no handler yet'}`,
        );
      if (info.canonical === 'Exit' || info.canonical === 'Stop') result.stopped = true;
      continue;
    }

    // Ignored: a dropped feature or session-only state.
    report(line.line, info.canonical, 'warning', `${info.canonical}: ${info.reason ?? 'ignored'}`);
  }

  return result;
}

function contextFor(
  line: number,
  command: string,
  args: string[],
  placeholders: Readonly<Record<string, string>>,
  report: (line: number, command: string, level: ScriptMessageLevel, text: string) => void,
  stop: () => void,
): ScriptContext {
  return {
    line,
    command,
    // Hooks get the placeholders expanded, like `vp_render.py` does.
    args: args.map((argument) => expandPlaceholders(argument, placeholders)),
    path: expandPlaceholders(args[0] ?? '', placeholders),
    report: (level, text) => report(line, command, level, text),
    stop,
  };
}
