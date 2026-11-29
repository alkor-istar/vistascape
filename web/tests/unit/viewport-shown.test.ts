/**
 * The viewport's keyboard flight only acts while its canvas is on screen:
 * `ViewportHost` keeps the component mounted after File ▸ Exit and while the
 * narrow layout's drawer holding it is closed, with its host out of the
 * document.
 */
import { describe, expect, it } from 'vitest';

import { viewportShown } from '@/app/layout/Viewport';

describe('viewportShown', () => {
  it('is false for a missing or detached canvas and true once in the document', () => {
    expect(viewportShown(null)).toBe(false);
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    host.append(canvas);
    expect(viewportShown(canvas)).toBe(false);
    document.body.append(host);
    expect(viewportShown(canvas)).toBe(true);
    // A slot that goes away takes the host out of the document.
    host.remove();
    expect(viewportShown(canvas)).toBe(false);
  });
});
