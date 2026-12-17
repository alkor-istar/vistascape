import { useEffect, useState } from 'react';
import styled from 'styled-components';

import { sceneBlobStore } from '@/io/blobStore';
import { bundledTexture, bundledTextureUrl } from '@/scene/bundledAssets';
import type { TextureRef } from '@/scene/document';

const Box = styled.span<{ $size: number }>`
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: ${({ $size }) => $size}px;
  height: ${({ $size }) => $size}px;
  overflow: hidden;
  font-size: 9px;
  color: ${({ theme }) => theme.app.textMuted};
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.app.panelBackground};

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
`;

/** Embedded textures decoded once per blob id: a small data URL, or null on failure. */
const blobThumbs = new Map<string, Promise<string | null>>();

async function renderBlobThumb(ref: TextureRef): Promise<string | null> {
  if (!ref.blobId || ref.width <= 0 || ref.height <= 0) return null;
  const bytes = await sceneBlobStore().get(ref.blobId);
  if (!bytes || bytes.length < ref.width * ref.height * 4) return null;
  const source = globalThis.document.createElement('canvas');
  source.width = ref.width;
  source.height = ref.height;
  const sourceContext = source.getContext('2d');
  if (!sourceContext) return null;
  sourceContext.putImageData(
    new ImageData(
      new Uint8ClampedArray(bytes.slice(0, ref.width * ref.height * 4).buffer),
      ref.width,
      ref.height,
    ),
    0,
    0,
  );
  const small = globalThis.document.createElement('canvas');
  small.width = 48;
  small.height = 48;
  const context = small.getContext('2d');
  if (!context) return null;
  context.drawImage(source, 0, 0, 48, 48);
  return small.toDataURL('image/png');
}

function blobThumb(ref: TextureRef): Promise<string | null> {
  const key = ref.blobId ?? '';
  let pending = blobThumbs.get(key);
  if (!pending) {
    pending = renderBlobThumb(ref).catch(() => null);
    blobThumbs.set(key, pending);
  }
  return pending;
}

export interface TextureThumbProps {
  texture: TextureRef | null;
  size?: number;
}

/**
 * A texture thumbnail: the bundled image by URL, an embedded file decoded from
 * the blob store (cached by blob id), or an empty box when the slot has none.
 */
export function TextureThumb({ texture, size = 24 }: TextureThumbProps) {
  const bundled = texture && !texture.blobId ? bundledTexture(texture.name) : undefined;
  const [blobUrl, setBlobUrl] = useState<{ id: string; url: string | null } | null>(null);
  const blobId = texture?.blobId ?? null;
  useEffect(() => {
    if (!texture || !blobId) return undefined;
    let live = true;
    void blobThumb(texture).then((url) => {
      if (live) setBlobUrl({ id: blobId, url });
    });
    return () => {
      live = false;
    };
  }, [texture, blobId]);

  if (!texture) return <Box $size={size} aria-hidden title="No texture" />;
  const title = texture.name;
  if (bundled) {
    return (
      <Box $size={size} aria-hidden title={title}>
        <img src={bundledTextureUrl(bundled.file)} alt="" loading="lazy" />
      </Box>
    );
  }
  const url = blobUrl && blobUrl.id === blobId ? blobUrl.url : null;
  return (
    <Box $size={size} aria-hidden title={title}>
      {url ? <img src={url} alt="" /> : 'file'}
    </Box>
  );
}
