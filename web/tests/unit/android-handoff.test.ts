// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { offerHandoff } from '@/app/exportHandoff';
import { useToastStore } from '@/app/ui/toasts';
import { openFile } from '@/io/fileAccess';

const nav = navigator as unknown as Record<string, unknown>;

afterEach(() => {
  useToastStore.getState().clear();
  delete nav.share;
  delete nav.canShare;
  vi.restoreAllMocks();
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
});

describe('export hand-off toast', () => {
  const file = new File([new Uint8Array(2)], 'clip.mp4', { type: 'video/mp4' });

  it('shares from the toast action and deletes the file afterwards', async () => {
    nav.share = vi.fn().mockResolvedValue(undefined);
    nav.canShare = () => true;
    const remove = vi.fn().mockResolvedValue(undefined);
    offerHandoff({ file, remove, message: 'clip.mp4 is ready' });
    const toast = useToastStore.getState().toasts[0]!;
    expect(toast.action?.label).toBe('Share');
    expect(toast.sticky).toBe(true);
    toast.action!.onClick();
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    expect(nav.share).toHaveBeenCalled();
  });

  it('offers a plain save without file sharing and keeps the file', () => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const remove = vi.fn().mockResolvedValue(undefined);
    offerHandoff({ file, remove, message: 'ready' });
    const toast = useToastStore.getState().toasts[0]!;
    expect(toast.action?.label).toBe('Save');
    toast.action!.onClick();
    expect(URL.createObjectURL).toHaveBeenCalledWith(file);
    expect(remove).not.toHaveBeenCalled();
  });

  it('falls back to Save when the sheet is dismissed', async () => {
    nav.share = vi.fn().mockRejectedValue(new DOMException('x', 'AbortError'));
    nav.canShare = () => true;
    const remove = vi.fn();
    offerHandoff({ file, remove, message: 'ready' });
    useToastStore.getState().toasts[0]!.action!.onClick();
    await vi.waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.action?.label === 'Save')).toBe(true),
    );
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('open picker on a coarse pointer', () => {
  function pickWith(name: string) {
    (globalThis as { matchMedia?: unknown }).matchMedia = () => ({ matches: true });
    let created: HTMLInputElement | null = null;
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const element = create(tag);
      if (tag === 'input') {
        created = element as HTMLInputElement;
        created.click = () => {
          Object.defineProperty(created!, 'files', {
            value: [new File([new Uint8Array([1])], name)],
          });
          created!.dispatchEvent(new Event('change'));
        };
      }
      return element;
    });
    return { result: openFile('.v4s,.scm', 'Landscape'), input: () => created! };
  }

  it('drops the extension filter and accepts a valid file', async () => {
    const { result, input } = pickWith('a.v4s');
    expect((await result)?.name).toBe('a.v4s');
    expect(input().accept).toBe('');
  });

  it('rejects a wrong extension with a toast', async () => {
    const { result } = pickWith('notes.txt');
    expect(await result).toBeNull();
    const toast = useToastStore.getState().toasts[0]!;
    expect(toast.tone).toBe('error');
    expect(toast.detail).toMatch(/notes\.txt/);
  });
});
