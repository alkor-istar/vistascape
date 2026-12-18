import styled from 'styled-components';

export const JOYSTICK_BASE_PX = 128;
const BASE_PX = JOYSTICK_BASE_PX;

const Root = styled.div`
  display: inline-flex;
  pointer-events: none;
  user-select: none;
`;

const Base = styled.div`
  position: relative;
  flex: none;
  width: ${BASE_PX}px;
  height: ${BASE_PX}px;
  border-radius: 50%;
  box-sizing: border-box;
  background: ${({ theme }) => theme.material};
  border: 2px solid;
  border-color: ${({ theme }) =>
    `${theme.borderDarkest} ${theme.borderLightest} ${theme.borderLightest} ${theme.borderDarkest}`};
  opacity: 0.4;
`;

const Knob = styled.div`
  position: absolute;
  top: 50%;
  left: 50%;
  width: 56px;
  height: 56px;
  margin: -28px 0 0 -28px;
  border-radius: 50%;
  box-sizing: border-box;
  background: ${({ theme }) => theme.material};
  border: 2px solid;
  border-color: ${({ theme }) =>
    `${theme.borderLightest} ${theme.borderDarkest} ${theme.borderDarkest} ${theme.borderLightest}`};
  pointer-events: none;
`;

export interface JoystickProps {
  /** Knob offset from the centre in px (already clipped to the base radius). */
  knob?: { x: number; y: number };
  className?: string;
}

/**
 * The virtual stick's picture. It takes no input itself: the viewport's touch
 * gestures drive it (`touchStick.ts`), so it only appears under a finger.
 */
export function Joystick({ knob = { x: 0, y: 0 }, className }: JoystickProps) {
  return (
    <Root className={className} data-testid="joystick">
      <Base role="presentation" data-testid="joystick-base">
        <Knob
          data-testid="joystick-knob"
          style={{ transform: `translate(${knob.x}px, ${knob.y}px)` }}
        />
      </Base>
    </Root>
  );
}
