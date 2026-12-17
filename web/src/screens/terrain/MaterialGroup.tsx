/**
 * The Shading screen's Enhanced "Material blending" group: the main
 * `material_rules` knobs of the material splatting (`render/materialSplat.ts`).
 * The remaining fields keep their values; a fuller material editor can edit
 * the whole table later.
 */
import { Field, SliderField } from '@/app/ui';
import { MATERIAL_RULE_FIELDS, type MaterialRules } from '@/render/materialSplat';
import { SCENE_DEFAULTS, type SceneSettings } from '@/scene/schema.gen';
import { selectSettings, useSceneStore } from '@/scene/store';

import { Group, GroupTitle, applySettings as apply } from '../shared';

interface Knob {
  field: keyof MaterialRules;
  label: string;
  help: string;
  max: number;
  step: number;
}

const KNOBS: readonly Knob[] = [
  {
    field: 'cliffBlendDeg',
    label: 'Cliff blend',
    help: 'Degrees on each side of the cliff angle over which ground and cliff colours blend (0 = the classic hard edge).',
    max: 20,
    step: 0.5,
  },
  {
    field: 'snowBlend',
    label: 'Snow blend',
    help: 'Metres above and below the snow line over which snow blends in (0 = the classic hard line).',
    max: 200,
    step: 1,
  },
  {
    field: 'sedimentAmount',
    label: 'Sediment',
    help: 'How strongly the sediment colour (Bare 1 by default) collects in hollows, wet ground and erosion deposits (0 = none).',
    max: 1,
    step: 0.05,
  },
  {
    field: 'wetDarkening',
    label: 'Wet darkening',
    help: 'How much wet ground (valley floors, drainage lines) darkens.',
    max: 1,
    step: 0.05,
  },
  {
    field: 'heightBlend',
    label: 'Height blend',
    help: "Sharpens the blends with the textures' relief, so stones show through grass at a boundary (0 = a smooth fade).",
    max: 1,
    step: 0.05,
  },
  {
    field: 'normalStrength',
    label: 'Texture relief',
    help: 'Strength of the lighting relief derived from the ground textures (0 = flat). Needs textured ground.',
    max: 2,
    step: 0.05,
  },
];

export function MaterialGroup() {
  const settings = useSceneStore(selectSettings);
  const rules = (settings.material_rules ?? SCENE_DEFAULTS.material_rules) as readonly number[];
  const set = (field: keyof MaterialRules, value: number): void => {
    const next = [...rules];
    next[MATERIAL_RULE_FIELDS.indexOf(field)] = value;
    apply({ material_rules: next as SceneSettings['material_rules'] }, `material-rules-${field}`);
  };
  return (
    <Group>
      <GroupTitle>Material blending</GroupTitle>
      {KNOBS.map((knob) => (
        <Field key={knob.field} label={knob.label} help={`${knob.help} Enhanced features only.`}>
          <SliderField
            value={rules[MATERIAL_RULE_FIELDS.indexOf(knob.field)] ?? 0}
            min={0}
            max={knob.max}
            step={knob.step}
            ariaLabel={knob.label}
            onChange={(value) => set(knob.field, value)}
          />
        </Field>
      ))}
    </Group>
  );
}
