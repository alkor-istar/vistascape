import { TextInput } from 'react95';
import styled from 'styled-components';

const Wrap = styled.div`
  min-width: 0;
`;

export interface TextFieldProps {
  value: string;
  /** Called on every keystroke — the field is uncontrolled by the caller's rules. */
  onChange?: (value: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  width?: number | string;
  className?: string;
}

/**
 * Single-line text input on top of react95's `TextInput`. Screens use this
 * instead of importing react95 directly (the wrapper rule, port-plan §6).
 */
export function TextField({
  value,
  onChange,
  disabled = false,
  readOnly = false,
  placeholder,
  id,
  ariaLabel,
  width = '100%',
  className,
}: TextFieldProps) {
  return (
    <Wrap className={className}>
      <TextInput
        id={id}
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        readOnly={readOnly}
        placeholder={placeholder}
        style={{ width }}
        onChange={(event) => onChange?.(event.currentTarget.value)}
      />
    </Wrap>
  );
}
