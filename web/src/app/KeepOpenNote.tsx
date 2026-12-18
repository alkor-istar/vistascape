/**
 * "Keep VistaScape open until the render finishes": shown on touch devices
 * only (a coarse pointer), where a hidden or locked page is frozen and a long
 * render stops. Desktop shows nothing, so its dialogs are unchanged.
 */
import styled from 'styled-components';

import { isCoarsePointer } from '@/render/gpu/tierRuntime';

const Note = styled.p`
  margin: 0;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export function KeepOpenNote() {
  if (!isCoarsePointer()) return null;
  return <Note data-testid="keep-open-note">Keep VistaScape open until the render finishes.</Note>;
}
