/**
 * The renderer's two antialiasing reduce filters (R3, AA/dither note §1).
 *
 * `downsampleBox` is the visible Linear type; `downsampleGaussian` is the hidden
 * Shift+click Gaussian type (4×4 kernel), and `antialiasFilterFor` is the
 * selection the renderer makes from the scene's
 * `antialiasing` value and the effective supersampling factor. All pure array
 * code, no WebGL.
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { ImageScreen } from '@/screens/ImageScreen';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

import {
  antialiasFilterFor,
  downsampleBox,
  downsampleFrame,
  downsampleGaussian,
} from '@/render/tiles';

/** A `width × height` RGBA buffer filled from a per-pixel callback. */
function makeFrame(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number],
): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixel(x, y);
      const index = (y * width + x) * 4;
      out[index] = r;
      out[index + 1] = g;
      out[index + 2] = b;
      out[index + 3] = a;
    }
  }
  return out;
}

const channels = (rgba: Uint8Array, x: number, y: number, width: number) => {
  const index = (y * width + x) * 4;
  return Array.from(rgba.subarray(index, index + 4));
};

/** The 4×4 Gaussian kernel, row-major (sum 600). */
const KERNEL = [10, 20, 20, 10, 20, 100, 100, 20, 20, 100, 100, 20, 10, 20, 20, 10];

describe('downsampleGaussian', () => {
  it('reproduces a constant image exactly, edge pixels included', () => {
    // 6×6 source = 3×3 output; every output pixel's window reaches a border
    // except the centre, so a constant field proves the skipped taps
    // renormalise instead of darkening.
    const source = makeFrame(6, 6, () => [10, 20, 30, 255]);
    const out = downsampleGaussian(source, 3, 3);
    expect(out).toHaveLength(3 * 3 * 4);
    for (let y = 0; y < 3; y += 1) {
      for (let x = 0; x < 3; x += 1) {
        expect(channels(out, x, y, 3)).toEqual([10, 20, 30, 255]);
      }
    }
  });

  it('spreads an impulse with the 10/20/100 weights and rounds half up', () => {
    // 6×6 source = 3×3 output. A single red pixel at (2,2) is kernel position
    // (row 1, col 1) = 100 for the interior output pixel (1,1).
    const source = makeFrame(6, 6, (x, y) =>
      x === 2 && y === 2 ? [255, 0, 0, 255] : [0, 0, 0, 0],
    );
    const out = downsampleGaussian(source, 3, 3);

    // Full 600 weight: 255·100 / 600 = 42.5 → (25500 + 300) / 600 = 43,
    // i.e. round half up exactly as `(sum + weight/2) / weight`.
    expect(channels(out, 1, 1, 3)).toEqual([43, 0, 0, 255]);

    // Output (0,0) reaches (2,2) at kernel (row 3, col 3) = 10, but its window
    // loses the taps outside the frame: accumulated weight 490.
    // (255·10 + 245) / 490 = 2795 / 490 = 5.70 → 5.
    expect(channels(out, 0, 0, 3)[0]).toBe(5);

    // The kernel's radius is 2 source pixels, so output (2,1) (window x 3..6)
    // cannot see the impulse at all.
    expect(channels(out, 2, 1, 3)[0]).toBe(0);
  });

  it('uses the far kernel weight on the other side of an impulse', () => {
    // Impulse at (4,4) is kernel (row 3, col 3) = 10 for output (1,1):
    // 255·10 / 600 = 4.25 → (2550 + 300) / 600 = 4 (round to nearest).
    const source = makeFrame(6, 6, (x, y) =>
      x === 4 && y === 4 ? [255, 0, 0, 255] : [0, 0, 0, 0],
    );
    const out = downsampleGaussian(source, 3, 3);
    expect(channels(out, 1, 1, 3)[0]).toBe(4);
    // Output (0,0)'s window (x −1..2) never reaches x=4.
    expect(channels(out, 0, 0, 3)[0]).toBe(0);
  });

  it('renormalises a border pixel rather than darkening it', () => {
    // Left half white, right half black. The leftmost output column's window
    // is clipped but must still read pure white where all its taps are white.
    const source = makeFrame(8, 4, (x) => (x < 4 ? [200, 100, 50, 255] : [0, 0, 0, 255]));
    const out = downsampleGaussian(source, 4, 2);
    expect(channels(out, 0, 0, 4)).toEqual([200, 100, 50, 255]);
    // Output (1,0) straddles the boundary at x=4 through its +2 tap (black).
    // White weight 490 / total 540 → (200·490 + 270) / 540 = 181.8 → 181.
    // Dividing by the full 600 instead (no renormalisation) would give 163.
    expect(channels(out, 1, 0, 4)[0]).toBe(181);
  });

  it('takes alpha from the top-left sample of the 2×2 cell, as the format does', () => {
    // The format returns source(2x,2y) & 0xff000000; it does not average alpha.
    const source = makeFrame(4, 4, (x, y) => {
      const topLeft = x % 2 === 0 && y % 2 === 0;
      return [0, 0, 0, topLeft ? 200 : 50];
    });
    const out = downsampleGaussian(source, 2, 2);
    // All four alpha values average to 125, so 200 proves the rule.
    expect(channels(out, 0, 0, 2)[3]).toBe(200);
    expect(channels(out, 1, 0, 2)[3]).toBe(200);
    expect(channels(out, 1, 1, 2)[3]).toBe(200);
  });

  it('differs from the box on a hard edge (the stronger, two-pixel-wide blur)', () => {
    const source = makeFrame(8, 8, (x) => (x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const gaussian = downsampleGaussian(source, 4, 4);
    const box = downsampleBox(source, 4, 4, 2);
    expect(Buffer.from(gaussian).equals(Buffer.from(box))).toBe(false);
    // Both leave the far interior untouched (SSAA of a constant field).
    expect(channels(gaussian, 0, 0, 4)).toEqual([255, 255, 255, 255]);
    expect(channels(gaussian, 3, 3, 4)).toEqual([0, 0, 0, 255]);
    // The Gaussian pulls more of the opposite side across the boundary than
    // the 2×2 box does: at the first black column (source x=4) the box is 0
    // (cell x=4,5) while the Gaussian still sees white taps.
    expect(channels(box, 2, 2, 4)[0]).toBe(0);
    expect(channels(gaussian, 2, 2, 4)[0]).toBeGreaterThan(0);
  });

  it('uses exactly the decoded kernel (weights sum to 600 in the interior)', () => {
    expect(KERNEL.reduce((sum, weight) => sum + weight, 0)).toBe(600);
    // A ramp whose value is the kernel weight itself: the interior output is
    // sum(weight · weight) / 600, a hand-computable integer check.
    const expected = KERNEL.reduce((sum, weight) => sum + weight * weight, 0) / 600;
    const expectedRounded = Math.floor(
      (KERNEL.reduce((sum, weight) => sum + weight * weight, 0) + 300) / 600,
    );
    // 10²·4 + 20²·8 + 100²·4 = 400 + 3200 + 40000 = 43600; 43600/600 = 72.67.
    expect(expected).toBeCloseTo(72.6667, 3);
    const source = makeFrame(6, 6, (x, y) => {
      // Source pixel (2..5, 2..5) carries the kernel value at its position
      // inside the window of output (1,1) (window x,y = 1..4).
      const inWindow = x >= 1 && x <= 4 && y >= 1 && y <= 4;
      const value = inWindow ? KERNEL[(y - 1) * 4 + (x - 1)]! : 0;
      return [value, value, value, 255];
    });
    const out = downsampleGaussian(source, 3, 3);
    // Output (1,1) is the fully in-range interior pixel.
    expect(channels(out, 1, 1, 3)[0]).toBe(expectedRounded);
  });
});

describe('antialias filter selection (the scene field, not a new setting)', () => {
  it('picks the box for Linear (1) and the Gaussian for the hidden type (2) at 2×', () => {
    expect(antialiasFilterFor(1, 2)).toBe('box');
    expect(antialiasFilterFor(2, 2)).toBe('gaussian');
  });

  it('keeps the box when VistaScape supersamples above the renderer 2×', () => {
    // The Gaussian kernel spans the expected 2× cell only; `image_supersample`
    // is a port addition, so 4× stays on the box (documented choice).
    expect(antialiasFilterFor(2, 4)).toBe('box');
    expect(antialiasFilterFor(2, 3)).toBe('box');
  });

  it('treats unknown values as the box and needs a supersampled frame', () => {
    expect(antialiasFilterFor(1, 1)).toBe('box');
    expect(antialiasFilterFor(0, 1)).toBe('box');
    expect(antialiasFilterFor(0, 2)).toBe('box');
    expect(antialiasFilterFor(2, 1)).toBe('box');
    expect(antialiasFilterFor(3, 2)).toBe('box');
    expect(antialiasFilterFor(-1, 2)).toBe('box');
  });
});

describe('downsampleFrame dispatch', () => {
  const source = () =>
    makeFrame(4, 4, (x, y) => (x === 2 && y === 2 ? [255, 0, 0, 255] : [0, 0, 0, 0]));

  it('is the identity when nothing was supersampled (antialiasing off)', () => {
    const rgba = source();
    expect(downsampleFrame(rgba, 2, 2, 1, 'gaussian')).toBe(rgba);
    expect(downsampleFrame(rgba, 2, 2, 1, 'box')).toBe(rgba);
  });

  it('runs the Gaussian at factor 2 and only the Gaussian there', () => {
    const gaussian = downsampleFrame(source(), 2, 2, 2, 'gaussian');
    expect(Buffer.from(gaussian).equals(Buffer.from(downsampleGaussian(source(), 2, 2)))).toBe(
      true,
    );
    const box = downsampleFrame(source(), 2, 2, 2, 'box');
    expect(Buffer.from(box).equals(Buffer.from(downsampleBox(source(), 2, 2, 2)))).toBe(true);
    expect(Buffer.from(box).equals(Buffer.from(gaussian))).toBe(false);
  });

  it('falls back to the box above 2× even when asked for the Gaussian', () => {
    const wide = makeFrame(6, 6, (x, y) => [x * 10, y * 10, 0, 255]);
    const out = downsampleFrame(wide, 2, 2, 3, 'gaussian');
    expect(Buffer.from(out).equals(Buffer.from(downsampleBox(wide, 2, 2, 3)))).toBe(true);
  });
});

describe('Image screen Antialiasing toggle: the hidden Shift gesture', () => {
  afterEach(() => {
    useSceneStore.getState().replaceDocument(createDefaultDocument());
  });

  const fieldOf = (label: string): HTMLElement => {
    const found = screen
      .getAllByText(label)
      .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
      .find((element) => element !== null);
    if (!found) throw new Error(`no field labelled ${label}`);
    return found;
  };
  const toggle = () => within(fieldOf('Antialiasing')).getByRole('checkbox');
  const setting = () => useSceneStore.getState().document.settings.antialiasing;

  it('keeps the normal click on Linear (1) and off (0)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);
    expect(setting()).toBe(1);
    await user.click(toggle());
    expect(setting()).toBe(0);
    await user.click(toggle());
    expect(setting()).toBe(1);
  });

  it('turns the hidden Gaussian type on with Shift and off on the next Shift click', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);
    await user.click(toggle());
    expect(setting()).toBe(0);
    // Shift + click while off: the expected hidden type, value 2.
    await user.keyboard('{Shift>}');
    await user.click(toggle());
    await user.keyboard('{/Shift>}');
    expect(setting()).toBe(2);
    // A normal click still turns it off (the toggle is checked).
    await user.click(toggle());
    expect(setting()).toBe(0);
    // Shift + click on a Linear (1) scene also turns it off, not to Gaussian.
    expect(setting()).toBe(0);
    await user.click(toggle());
    expect(setting()).toBe(1);
    await user.keyboard('{Shift>}');
    await user.click(toggle());
    await user.keyboard('{/Shift>}');
    expect(setting()).toBe(0);
  });

  it('documents the gesture in a tooltip instead of a visible field', () => {
    renderWithTheme(<ImageScreen />);
    const target = within(fieldOf('Antialiasing')).getByRole('checkbox').closest('span');
    expect(target?.getAttribute('title')).toContain('Gaussian');
  });
});
