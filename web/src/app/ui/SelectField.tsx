import { Select } from 'react95';
import styled from 'styled-components';

const Wrap = styled.div`
  min-width: 0;
`;

export interface SelectOption<T extends string | number> {
  label: string;
  value: T;
}

export interface SelectFieldProps<T extends string | number> {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  ariaLabel?: string;
  width?: number | string;
  className?: string;
}

/** Enum field on top of react95's Select. */
export function SelectField<T extends string | number>({
  value,
  options,
  onChange,
  disabled = false,
  ariaLabel,
  width = '100%',
  className,
}: SelectFieldProps<T>) {
  return (
    <Wrap className={className}>
      <Select<T>
        aria-label={ariaLabel}
        value={value}
        options={options.map((option) => ({ ...option }))}
        disabled={disabled}
        width={width}
        onChange={(option) => {
          if (option) onChange(option.value);
        }}
      />
    </Wrap>
  );
}
