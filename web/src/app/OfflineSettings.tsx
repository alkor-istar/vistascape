/**
 * Settings ▸ Offline and storage: the opt-in texture pack and the browser's
 * storage estimate. Only meaningful in a built app (the worker serves the
 * cached files); in development it still lists the usage.
 */
import { useEffect, useState } from 'react';

import { Button, Toggle } from '@/app/ui';
import {
  offlineCacheSupported,
  refreshOfflineCount,
  removeOfflineTextures,
  startOfflineDownload,
  useOfflineJob,
} from '@/pwa/offlineJob';
import {
  allTextureUrls,
  offlinePackWanted,
  readOfflineEnvironment,
  readOfflinePref,
  writeOfflinePref,
} from '@/pwa/offlinePack';
import {
  formatBytes,
  readStorageUsage,
  requestPersistentStorage,
  type StorageUsage,
} from '@/pwa/storage';

export function OfflineSettings() {
  const job = useOfflineJob();
  const [wanted, setWanted] = useState(() =>
    offlinePackWanted(readOfflinePref(globalThis.localStorage), readOfflineEnvironment()),
  );
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const supported = offlineCacheSupported();
  const total = allTextureUrls().length;

  useEffect(() => {
    void refreshOfflineCount();
  }, []);
  useEffect(() => {
    let cancelled = false;
    void readStorageUsage().then((next) => {
      if (!cancelled) setUsage(next);
    });
    return () => {
      cancelled = true;
    };
  }, [job.running, job.cached]);

  const toggle = (on: boolean) => {
    setWanted(on);
    writeOfflinePref(globalThis.localStorage, on);
    if (on) void startOfflineDownload();
    else void removeOfflineTextures();
  };
  const persist = () =>
    void requestPersistentStorage().then(() => readStorageUsage().then(setUsage));

  return (
    <section
      aria-label="Offline and storage"
      style={{ display: 'grid', gap: 4, marginBottom: 14 }}
      data-testid="offline-settings"
    >
      <h3 style={{ margin: 0, fontSize: 11, letterSpacing: '0.04em', textTransform: 'uppercase' }}>
        Offline and storage
      </h3>
      <Toggle
        checked={wanted}
        disabled={!supported}
        onChange={toggle}
        label="Download all textures for offline"
      />
      <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5 }} data-testid="offline-status">
        {job.running
          ? `Downloading textures: ${job.done} of ${job.total}…`
          : job.cached === null
            ? 'The app itself works offline once it has been opened online.'
            : `${job.cached} of ${total} textures stored on this device.${job.failed > 0 ? ` ${job.failed} could not be downloaded; they are retried next time.` : ''}`}{' '}
        The pack is about 12 MB. Textures you use are kept for offline either way.
      </p>
      <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5 }} data-testid="storage-status">
        {usage
          ? `Browser storage: ${formatBytes(usage.usage)} used of ${formatBytes(usage.quota)}; ${usage.persisted ? 'kept unless you clear it' : 'may be cleared by the browser when space runs low'}.`
          : 'Browser storage usage is not available here.'}
      </p>
      {usage && usage.persisted === false ? (
        <div>
          <Button onClick={persist}>Keep my data on this device</Button>
        </div>
      ) : null}
    </section>
  );
}
