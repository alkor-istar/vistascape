import type { ReactNode } from 'react';
import styled, { css } from 'styled-components';

import { isTouch, TOUCH_LABEL_PX, TOUCH_ROW_GAP_PX, TOUCH_TARGET_PX } from './density';
import { KeyButton, type KeyableTarget } from './KeyButton';
import { Tooltip } from './Tooltip';

const Row = styled.div<{ $inline: boolean }>`
  display: grid;
  /* Inline: the label takes every pixel the control does not need, and the
     control sits flush right, so a long label is not clipped by a fixed
     control column. */
  grid-template-columns: ${({ $inline }) => ($inline ? 'minmax(0, 1fr) auto' : '1fr')};
  align-items: center;
  gap: ${({ $inline }) => ($inline ? '4px' : '2px')};
  min-width: 0;
  ${(props) =>
    isTouch(props) &&
    css`
      gap: ${TOUCH_ROW_GAP_PX}px;
      min-height: ${TOUCH_TARGET_PX}px;
      /* Inline fields stack at touch density: label above, the control (with
         its 48 px steppers) gets the full sheet width. */
      grid-template-columns: minmax(0, 1fr);
    `}
`;

const LabelRow = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
`;

const Label = styled.label`
  color: ${({ theme }) => theme.canvasText};
  font-size: 16px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  ${(props) =>
    isTouch(props) &&
    css`
      font-size: ${TOUCH_LABEL_PX}px;
    `}
`;

const Help = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  border: 1px solid ${({ theme }) => theme.borderDark};
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  font-size: 9px;
  line-height: 1;
  cursor: help;
  flex: none;
  /* The pixel font's ink sits slightly above its line box; a 1px lift centres
     the icon on the label's glyphs rather than on the leading. */
  position: relative;
  top: -1px;
  ${(props) =>
    isTouch(props) &&
    css`
      /* A 48 px target (the box itself, so it measures 48) drawing a 24 px
         icon; negative margins keep the row's layout unchanged. */
      width: ${TOUCH_TARGET_PX}px;
      height: ${TOUCH_TARGET_PX}px;
      margin: -12px;
      border: 0;
      background: transparent;
      font-size: 14px;
      &::before {
        content: '';
        position: absolute;
        top: 50%;
        left: 50%;
        width: 24px;
        height: 24px;
        transform: translate(-50%, -50%);
        border: 1px solid ${({ theme }) => theme.borderDark};
        background: ${({ theme }) => theme.material};
        z-index: -1;
      }
      isolation: isolate;
    `}
`;

const Control = styled.div<{ $inline: boolean }>`
  min-width: 0;
  ${(props) => (props.$inline && !isTouch(props) ? 'justify-self: end;' : '')}
`;

export interface FieldProps {
  /** Visible label. */
  label: string;
  /** Tooltip text (the renderer's status-bar help string). */
  help?: string;
  /** Id of the control this label describes. */
  htmlFor?: string;
  /** Label left of the control instead of above it. */
  inline?: boolean;
  /**
   * The setting (and vector component) this field edits. While the keyframe
   * timeline is open an animatable setting shows a key button that adds a key
   * at the current frame (usability plan U8).
   */
  keyable?: KeyableTarget;
  className?: string;
  children: ReactNode;
}

/**
 * Label + help tooltip + control. Every screen field is wrapped in one of
 * these so labels, help text and spacing stay consistent (port-plan §6).
 */
export function Field({
  label,
  help,
  htmlFor,
  inline = false,
  keyable,
  className,
  children,
}: FieldProps) {
  return (
    <Row $inline={inline} className={className} data-testid="field">
      <LabelRow>
        <Label htmlFor={htmlFor}>{label}</Label>
        {help ? (
          <Tooltip text={help} enterDelay={400}>
            <Help role="img" aria-label={`Help: ${help}`} tabIndex={0}>
              ?
            </Help>
          </Tooltip>
        ) : null}
        {keyable ? <KeyButton target={keyable} /> : null}
      </LabelRow>
      <Control $inline={inline}>{children}</Control>
    </Row>
  );
}
