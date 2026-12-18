// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import {
  SHARED_FILE_TTL_MS,
  handleShareTarget,
  type SharedFileRecord,
  type SharedFileStore,
} from '@/pwa/shareTarget';

const SCOPE = 'https://example.test/app/';

function memoryStore(options: { fail?: boolean } = {}) {
  const records: SharedFileRecord[] = [];
  const prune = vi.fn(async (_cutoff: number) => undefined);
  const store: SharedFileStore = {
    put: async (record) => {
      if (options.fail) throw new Error('quota');
      records.push(record);
    },
    prune,
  };
  return { store, records, prune };
}

function post(form: FormData): Request {
  return new Request(`${SCOPE}share-target`, { method: 'POST', body: form });
}

describe('handleShareTarget', () => {
  it('stores the shared file and redirects to ?shared=<id> inside the scope', async () => {
    const { store, records, prune } = memoryStore();
    const form = new FormData();
    form.append('files', new File([new Uint8Array([1, 2, 3])], 'hills.vscape', { type: 'x/y' }));
    const response = await handleShareTarget(post(form), {
      store,
      scope: SCOPE,
      now: () => 1_000_000,
      newId: () => 'abc',
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${SCOPE}?shared=abc`);
    expect(prune).toHaveBeenCalledWith(1_000_000 - SHARED_FILE_TTL_MS);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'abc',
      name: 'hills.vscape',
      type: 'x/y',
      size: 3,
      createdAt: 1_000_000,
    });
    expect(await records[0]!.file.arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
  });

  it('redirects with an error flag when there is no usable file', async () => {
    const { store, records } = memoryStore();
    const empty = await handleShareTarget(post(new FormData()), { store, scope: SCOPE });
    expect(empty.headers.get('location')).toBe(`${SCOPE}?shared-error=empty`);
    const notForm = new Request(`${SCOPE}share-target`, { method: 'POST', body: 'plain' });
    const invalid = await handleShareTarget(notForm, { store, scope: SCOPE });
    expect(invalid.headers.get('location')).toBe(`${SCOPE}?shared-error=invalid`);
    expect(records).toHaveLength(0);
  });

  it('reports a storage failure instead of throwing', async () => {
    const { store } = memoryStore({ fail: true });
    const form = new FormData();
    form.append('files', new File(['x'], 'a.dem'));
    const response = await handleShareTarget(post(form), { store, scope: SCOPE });
    expect(response.headers.get('location')).toBe(`${SCOPE}?shared-error=storage`);
  });
});
