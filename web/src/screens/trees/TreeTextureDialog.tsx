/**
 * The renderer's "2D tree texture" dialog (docs/user-guide.md, control
 * 0x526): one image per species for the camera-facing billboard path.
 *
 * It is the tree group of the shared texture picker: Palm 0x22,
 * Oak 0x23, Cactus 0x24, Pine 0x25, with no Deformation column — the renderer's
 * tree dialog has none, and the renderer reads the species map by slot alone.
 * Without a species texture the 2D path draws its procedural blade fan, which
 * is also what the renderer does when no file is loaded.
 */
import { TexturePickerDialog } from '@/screens/texture/TexturePickerDialog';
import { textureGroup } from '@/screens/texture/textureSlots';

export interface TreeTextureDialogProps {
  open: boolean;
  onClose: () => void;
}

export function TreeTextureDialog({ open, onClose }: TreeTextureDialogProps) {
  return <TexturePickerDialog open={open} group={textureGroup('tree')} onClose={onClose} />;
}
