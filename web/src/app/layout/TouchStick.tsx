import { Joystick, JOYSTICK_BASE_PX } from '@/app/ui';
import { useLookStick, useStick } from '@/app/layout/touchStick';

/** The stick's picture, centred under the finger that is driving it. */
export function TouchStick() {
  const stick = useStick();
  const look = useLookStick();
  const half = JOYSTICK_BASE_PX / 2;
  return (
    <>
      {stick.active && (
        <div
          data-testid="touch-stick"
          data-mode={stick.mode}
          aria-hidden
          style={{
            position: 'fixed',
            left: stick.originX - half,
            top: stick.originY - half,
            zIndex: 4,
            pointerEvents: 'none',
          }}
        >
          <Joystick knob={{ x: stick.knobX, y: stick.knobY }} />
        </div>
      )}
      {look.active && (
        <div
          data-testid="touch-look-stick"
          aria-hidden
          style={{
            position: 'fixed',
            left: look.originX - half,
            top: look.originY - half,
            zIndex: 4,
            pointerEvents: 'none',
          }}
        >
          <Joystick knob={{ x: look.knobX, y: look.knobY }} />
        </div>
      )}
    </>
  );
}
