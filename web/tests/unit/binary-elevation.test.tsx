/**
 * Raw int16 elevation import (F3): the reader behind File ▸ Import ▸ Elevations
 * ▸ Binary Elevation Data… and the `LoadBinaryDEM` script command.
 *
 * Spec: docs/formats/dem.md § Raw int16 elevations.
 */
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { BinaryElevationDialog, binaryLayoutProblem } from '@/app/BinaryElevationDialog';
import { menuDefinitions } from '@/app/layout/MenuBar';
import { createLoadBinaryDEMHook } from '@/app/useSceneFile';
import {
  binaryElevationByteLength,
  guessBinaryLayout,
  readBinaryElevation,
  type BinaryElevationRequest,
} from '@/io/heightImport';
import { lookupCommand } from '@/scene/script/commands';
import { runScript } from '@/scene/script/interpreter';
import { createSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

/** int16 bytes in the given order. */
function samplesBytes(values: readonly number[], little = true): Uint8Array {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => view.setInt16(index * 2, value, little));
  return bytes;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

describe('readBinaryElevation', () => {
  it('reads little-endian samples in file order, row 0 = south', () => {
    // 3 × 2 raster: the first three values are the southern row.
    const raster = readBinaryElevation(samplesBytes([10, 20, 30, -5, 400, 1234]), {
      width: 3,
      height: 2,
      cellSize: 30,
    });
    expect(Array.from(raster.samples)).toEqual([10, 20, 30, -5, 400, 1234]);
    expect(raster.width).toBe(3);
    expect(raster.height).toBe(2);
    expect(raster.samples[0]).toBe(10);
    expect(raster.samples[3]).toBe(-5);
    expect(raster.format).toContain('little-endian');
  });

  it('reads big-endian samples when asked', () => {
    const bytes = samplesBytes([-1, 258, -32768, 1, 2, 3], false);
    const raster = readBinaryElevation(bytes, { width: 3, height: 2, byteOrder: 'big' });
    expect(Array.from(raster.samples)).toEqual([-1, 258, -32768, 1, 2, 3]);
    expect(raster.format).toContain('big-endian');
  });

  it('rejects a file whose size is not width × height × 2', () => {
    expect(() => readBinaryElevation(samplesBytes([1, 2, 3, 4]), { width: 3, height: 2 })).toThrow(
      /8 bytes.*3 × 2.*exactly 12 bytes/,
    );
  });

  it('skips the header and still requires the samples to fit exactly', () => {
    const bytes = concat([new Uint8Array(4), samplesBytes([7, 8, 9, 10, 11, 12])]);
    const raster = readBinaryElevation(bytes, { width: 3, height: 2, headerSkip: 4 });
    expect(Array.from(raster.samples)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(() => readBinaryElevation(bytes, { width: 3, height: 2, headerSkip: 6 })).toThrow(
      /exactly/,
    );
  });

  it('defaults the spacing to 30 m and keeps the sentinel', () => {
    const raster = readBinaryElevation(samplesBytes([1, -32768, 3, 4]), { width: 2, height: 2 });
    expect(raster.cellX).toBe(30);
    expect(raster.cellY).toBe(30);
    expect(raster.originX).toBe(0);
    expect(raster.originY).toBe(0);
    expect(raster.samples[1]).toBe(-32768);
    expect((raster.warnings ?? []).join(' ')).toContain('30 m cells assumed');
  });

  it('keeps an explicit spacing and the documented order', () => {
    const raster = readBinaryElevation(samplesBytes([1, 2, 3, 4, 5, 6]), {
      width: 2,
      height: 3,
      cellSize: 12.5,
    });
    expect(raster.cellX).toBe(12.5);
    expect(raster.cellY).toBe(12.5);
    expect((raster.warnings ?? []).join(' ')).not.toContain('cells assumed');
  });

  it('rejects a degenerate side and a non-positive spacing', () => {
    expect(() => readBinaryElevation(new Uint8Array(4), { width: 1, height: 2 })).toThrow(
      /width must be 2/,
    );
    expect(() =>
      readBinaryElevation(samplesBytes([1, 2, 3, 4]), { width: 2, height: 2, cellSize: 0 }),
    ).toThrow(/spacing must be positive/);
  });

  it('counts the byte length the dialog validates', () => {
    expect(binaryElevationByteLength(3, 2)).toBe(12);
    expect(binaryElevationByteLength(3, 2, 8)).toBe(20);
  });
});

describe('guessBinaryLayout', () => {
  it('reads a width × height pair from the file name when the size matches', () => {
    const guess = guessBinaryLayout(6 * 2 * 2, { name: 'ridge_6x2.bin' });
    expect([guess.width, guess.height]).toEqual([6, 2]);
    expect(guess.inferred).toBe('name');
  });

  it('infers a square raster from the file size', () => {
    const guess = guessBinaryLayout(16 * 16 * 2, { name: 'tile.bin' });
    expect([guess.width, guess.height]).toEqual([16, 16]);
    expect(guess.inferred).toBe('size');
  });

  it('falls back to the current grid when the size settles nothing', () => {
    const guess = guessBinaryLayout(6 * 2 * 2, { name: 'ridge_5x5.bin', fallback: [260, 260] });
    expect([guess.width, guess.height]).toEqual([260, 260]);
    expect(guess.inferred).toBe('grid');
    expect(guess.cellSize).toBe(30);
    expect(guess.byteOrder).toBe('little');
  });
});

describe('binaryLayoutProblem', () => {
  const draft = { width: 3, height: 2, headerSkip: 0, cellSize: 30, byteOrder: 'little' as const };

  it('accepts an exact size', () => {
    expect(binaryLayoutProblem(draft, 12)).toBeNull();
  });

  it('explains a size mismatch', () => {
    expect(binaryLayoutProblem(draft, 10)).toMatch(/10 bytes.*12 bytes/);
  });

  it('rejects bad dimensions and spacing', () => {
    expect(binaryLayoutProblem({ ...draft, width: 1 }, 12)).toMatch(/width must be/);
    expect(binaryLayoutProblem({ ...draft, height: 5000 }, 12)).toMatch(/height must be/);
    expect(binaryLayoutProblem({ ...draft, cellSize: 0 }, 12)).toMatch(/spacing must be/);
  });
});

describe('LoadBinaryDEM', () => {
  const header = 'Vista Script File\n\n';

  function deps(bytes: Uint8Array) {
    const calls: {
      name: string;
      bytes: Uint8Array;
      options: unknown;
    }[] = [];
    const read = vi.fn(async (_path: string, _context: unknown) => bytes);
    const install = vi.fn(async (name: string, data: Uint8Array, options: unknown) => {
      calls.push({ name, bytes: data, options });
    });
    return { read, import: install, calls };
  }

  it('is classified as a hook', () => {
    expect(lookupCommand('LoadBinaryDEM')?.kind).toBe('hook');
    expect(lookupCommand('loadbinarydem')?.canonical).toBe('LoadBinaryDEM');
  });

  it('reads the file and imports the parsed dimensions', async () => {
    const bytes = samplesBytes([1, 2, 3, 4, 5, 6]);
    const fake = deps(bytes);
    const store = createSceneStore();
    const result = await runScript(`${header}LoadBinaryDEM dems/ridge.bin 3 2 25\n`, store, {
      hooks: { LoadBinaryDEM: createLoadBinaryDEMHook(fake) },
    });
    expect(result.errors).toBe(0);
    // The read gets the script's path plus the hook's context (for the
    // picker fallback's run-log note, F10).
    expect(fake.read.mock.calls[0]?.[0]).toBe('dems/ridge.bin');
    expect(fake.read.mock.calls[0]?.[1]).toMatchObject({ command: 'LoadBinaryDEM', line: 3 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.name).toBe('ridge.bin');
    expect(fake.calls[0]?.bytes).toBe(bytes);
    expect(fake.calls[0]?.options).toEqual({
      width: 3,
      height: 2,
      byteOrder: 'little',
      headerSkip: 0,
      cellSize: 25,
    });
  });

  it('defaults the spacing to 30 m without a fourth argument', async () => {
    const fake = deps(samplesBytes([1, 2, 3, 4]));
    const result = await runScript(`${header}LoadBinaryDEM ridge.bin 2 2\n`, createSceneStore(), {
      hooks: { LoadBinaryDEM: createLoadBinaryDEMHook(fake) },
    });
    expect(result.errors).toBe(0);
    expect(fake.calls[0]?.options).toMatchObject({ width: 2, height: 2, cellSize: 30 });
  });

  it('fails headlessly when the dimensions are missing', async () => {
    const fake = deps(samplesBytes([1, 2, 3, 4]));
    const result = await runScript(`${header}LoadBinaryDEM ridge.bin\n`, createSceneStore(), {
      hooks: { LoadBinaryDEM: createLoadBinaryDEMHook(fake) },
    });
    expect(result.errors).toBe(1);
    expect(result.messages[0]?.text).toMatch(/needs a file, width and height/);
    expect(fake.read).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects a file that does not match the dimensions', async () => {
    const fake = deps(samplesBytes([1, 2, 3, 4]));
    const result = await runScript(`${header}LoadBinaryDEM ridge.bin 3 2\n`, createSceneStore(), {
      hooks: { LoadBinaryDEM: createLoadBinaryDEMHook(fake) },
    });
    expect(result.errors).toBe(1);
    expect(result.messages[0]?.text).toMatch(/8 bytes.*3 × 2.*exactly 12 bytes/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('File ▸ Import ▸ Elevations ▸ Binary Elevation Data', () => {
  it('wires the menu leaf to the import action', () => {
    const file = menuDefinitions.find((menu) => menu.id === 'file');
    const importEntry = file?.items.find(
      (entry) => entry.kind === 'item' && entry.label === 'Import',
    );
    if (importEntry?.kind !== 'item') throw new Error('Import submenu is missing');
    const elevations = (importEntry.items ?? []).find(
      (entry) => entry.kind === 'item' && entry.label === 'Elevations',
    );
    if (elevations?.kind !== 'item') throw new Error('Elevations submenu is missing');
    const leaf = (elevations.items ?? []).find(
      (entry) => entry.kind === 'item' && entry.label === 'Binary Elevation Data…',
    );
    expect(leaf?.kind === 'item' ? leaf.action : undefined).toBe('import-binary-elevations');
  });
});

describe('BinaryElevationDialog', () => {
  function request(byteLength: number): BinaryElevationRequest {
    return {
      fileName: 'ridge_3x2.bin',
      byteLength,
      guess: {
        width: 3,
        height: 2,
        headerSkip: 0,
        cellSize: 30,
        byteOrder: 'little',
        inferred: 'name',
      },
    };
  }

  it('accepts an exact layout', () => {
    const onAccept = vi.fn();
    renderWithTheme(
      <BinaryElevationDialog request={request(12)} onCancel={vi.fn()} onAccept={onAccept} />,
    );
    expect(screen.getByText(/south-west/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(onAccept).toHaveBeenCalledWith({
      width: 3,
      height: 2,
      byteOrder: 'little',
      headerSkip: 0,
      cellSize: 30,
    });
  });

  it('blocks a file that does not match the dimensions', () => {
    const onAccept = vi.fn();
    renderWithTheme(
      <BinaryElevationDialog request={request(10)} onCancel={vi.fn()} onAccept={onAccept} />,
    );
    expect(screen.getByRole('alert').textContent).toMatch(/10 bytes/);
    const button = screen.getByRole('button', { name: 'Import' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onAccept).not.toHaveBeenCalled();
  });
});
