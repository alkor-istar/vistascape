import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  Accordion,
  ColorSlot,
  Dialog,
  Field,
  NumberField,
  Panel,
  SelectField,
  SliderField,
  Toggle,
  Tooltip,
  Vec3Field,
} from '@/app/ui';
import { renderWithTheme } from './helpers';

/** NumberField as the app uses it: the parent stores the committed value. */
function NumberHarness({
  initial,
  onChange,
  ...rest
}: Omit<React.ComponentProps<typeof NumberField>, 'value' | 'onChange'> & {
  initial: number;
  onChange?: (value: number) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <NumberField
      {...rest}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
    />
  );
}

describe('Field', () => {
  it('renders its label and help tooltip trigger', () => {
    renderWithTheme(
      <Field label="Haze" help="Atmospheric haze.">
        <span>control</span>
      </Field>,
    );
    expect(screen.getByText('Haze')).toBeInTheDocument();
    expect(screen.getByLabelText('Help: Atmospheric haze.')).toBeInTheDocument();
    expect(screen.getByText('control')).toBeInTheDocument();
  });

  it('omits the help trigger when no help text is given', () => {
    renderWithTheme(
      <Field label="Haze">
        <span>control</span>
      </Field>,
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('Tooltip', () => {
  it('shows its text on hover and hides it on leave', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <Tooltip text="Working samples per side." enterDelay={0}>
        <button type="button">Help</button>
      </Tooltip>,
    );

    await user.hover(screen.getByRole('button', { name: 'Help' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Working samples per side.');
    // The tip lives in a body portal, outside the trigger's clipped panel.
    expect(screen.getByRole('tooltip').parentElement).toBe(document.body);

    await user.unhover(screen.getByRole('button', { name: 'Help' }));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('also opens from keyboard focus', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <Tooltip text="Focused help." enterDelay={0}>
        <button type="button">Help</button>
      </Tooltip>,
    );

    await user.tab();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Focused help.');
    await user.tab();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});

describe('NumberField', () => {
  it('commits on Enter', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} min={0} max={10} step={1} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '7{Enter}');

    expect(onChange).toHaveBeenCalledWith(7);
    expect(input).toHaveValue(7);
  });

  it('commits the rounded value on an integer step (what the field shows)', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} min={0} max={10} step={1} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '2.6{Enter}');

    expect(onChange).toHaveBeenCalledWith(3);
    expect(input).toHaveValue(3);
  });

  it('commits on blur', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} min={0} max={10} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '3');
    await userEvent.tab();

    expect(onChange).toHaveBeenCalledWith(3);
    expect(input).toHaveValue(3);
  });

  it('clamps out-of-range drafts on commit', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} min={0} max={10} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '42{Enter}');

    expect(onChange).toHaveBeenCalledWith(10);
    expect(input).toHaveValue(10);
  });

  it('reverts on Escape without committing', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, '9{Escape}');

    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue(5);
  });

  it('steps with the arrow keys', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} step={0.5} />);

    const input = screen.getByRole('spinbutton');
    await userEvent.click(input);
    await userEvent.keyboard('{ArrowUp}');
    expect(onChange).toHaveBeenCalledWith(5.5);
    expect(input).toHaveValue(5.5);

    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect(onChange).toHaveBeenLastCalledWith(0.5);
  });

  it('steps with the react95 stepper buttons', async () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} step={0.5} />);

    await userEvent.click(screen.getByTestId('increment'));
    expect(onChange).toHaveBeenLastCalledWith(5.5);

    await userEvent.click(screen.getByTestId('decrement'));
    expect(onChange).toHaveBeenLastCalledWith(5);
  });

  it('steps with the mouse wheel while hovering the field', () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} step={0.5} />);

    const input = screen.getByRole('spinbutton');
    fireEvent.wheel(input, { deltaY: -100 });
    expect(onChange).toHaveBeenLastCalledWith(5.5);
    expect(input).toHaveValue(5.5);

    fireEvent.wheel(input, { deltaY: 100 });
    expect(onChange).toHaveBeenLastCalledWith(5);
    expect(input).toHaveValue(5);
  });

  it('ignores the mouse wheel when disabled', () => {
    const onChange = vi.fn();
    renderWithTheme(<NumberHarness initial={5} onChange={onChange} step={0.5} disabled />);

    fireEvent.wheel(screen.getByRole('spinbutton'), { deltaY: -100 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('puts the id and accessible name on the control', () => {
    renderWithTheme(
      <NumberField id="probe" ariaLabel="Haze" value={5} onChange={() => undefined} />,
    );
    const input = screen.getByRole('spinbutton');
    expect(input).toHaveAttribute('id', 'probe');
    expect(screen.getByLabelText('Haze')).toBe(input);
  });

  it('reserves room for the step buttons and accepts size overrides', () => {
    renderWithTheme(
      <NumberField
        value={5}
        onChange={() => undefined}
        width={50}
        height={28}
        fontSize={12}
        stepperWidth={24}
        inputPadding={4}
      />,
    );

    const input = screen.getByRole('spinbutton');
    const numberInput = input.parentElement?.parentElement as HTMLElement;
    expect(numberInput.style.width).toBe('76px'); // 50 text + 24 steppers + 2 gutter
    const wrap = numberInput.parentElement?.parentElement as HTMLElement;
    expect(wrap.style.getPropertyValue('--nf-height')).toBe('28px');
    expect(wrap.style.getPropertyValue('--nf-font-size')).toBe('12px');
    expect(wrap.style.getPropertyValue('--nf-stepper-width')).toBe('24px');
    expect(wrap.style.getPropertyValue('--nf-padding-x')).toBe('4px');
  });

  it('renders no unit slot and reserves nothing without a unit', () => {
    const { container } = renderWithTheme(<NumberField value={5} onChange={() => undefined} />);
    const wrap = container.firstElementChild as HTMLElement;
    expect(wrap.style.getPropertyValue('--nf-unit-width')).toBe('0px');
    expect(wrap.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('draws the unit inside the text area and widens the input to fit it', () => {
    renderWithTheme(
      <NumberField value={5} onChange={() => undefined} unit="mm" width={50} stepperWidth={24} />,
    );
    const unit = screen.getByText('mm');
    expect(unit).toHaveAttribute('aria-hidden', 'true');
    const wrap = unit.parentElement?.parentElement as HTMLElement;
    expect(wrap.style.getPropertyValue('--nf-unit-width')).toBe('30px'); // 2 × 12 + 6
    const numberInput = screen.getByRole('spinbutton').parentElement?.parentElement as HTMLElement;
    expect(numberInput.style.width).toBe('106px'); // 50 + 30 unit + 24 steppers + 2 gutter
  });

  it('lets a field override the reserved unit width', () => {
    renderWithTheme(<NumberField value={5} onChange={() => undefined} unit="mm" unitWidth={28} />);
    const slot = screen.getByText('mm');
    expect(slot.parentElement?.parentElement?.style.getPropertyValue('--nf-unit-width')).toBe(
      '28px',
    );
  });

  it('applies the typed value from the apply button, beside the step buttons', async () => {
    const onApply = vi.fn();
    renderWithTheme(
      <NumberField value={5} onChange={() => undefined} onApply={onApply} applyLabel="Go" />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(onApply).toHaveBeenCalledWith(5);
  });

  it('shows the unit and formats to the step precision', () => {
    renderWithTheme(<NumberField value={12.5} onChange={() => undefined} step={0.01} unit="m" />);
    expect(screen.getByRole('spinbutton')).toHaveValue(12.5);
    expect(screen.getByText('m')).toBeInTheDocument();
  });

  it('formats integers without decimals', () => {
    renderWithTheme(<NumberField value={1250} onChange={() => undefined} step={1} unit="m" />);
    expect(screen.getByRole('spinbutton')).toHaveValue(1250);
  });
});

describe('SliderField', () => {
  it('renders a slider and a readout', () => {
    renderWithTheme(
      <SliderField value={35} min={0} max={100} step={1} unit="%" onChange={() => undefined} />,
    );
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '35');
    expect(screen.getByText('35 %')).toBeInTheDocument();
  });

  it('reports keyboard changes', async () => {
    const onChange = vi.fn();
    renderWithTheme(<SliderField value={35} min={0} max={100} step={1} onChange={onChange} />);

    await userEvent.click(screen.getByRole('slider'));
    await userEvent.keyboard('{ArrowRight}');

    expect(onChange).toHaveBeenCalledWith(36);
  });
});

describe('Vec3Field', () => {
  it('renders one input per axis and reports the edited axis', async () => {
    const onChange = vi.fn();
    renderWithTheme(<Vec3Field value={[0, 1, 2]} onChange={onChange} step={1} />);

    const inputs = screen.getAllByRole('spinbutton');
    expect(inputs).toHaveLength(3);
    expect(inputs[1]).toHaveValue(1);

    const y = screen.getByLabelText('y');
    await userEvent.clear(y);
    await userEvent.type(y, '5{Enter}');

    expect(onChange).toHaveBeenCalledWith([0, 5, 2]);
  });
});

describe('Toggle', () => {
  it('reflects and reports the checked state', async () => {
    const onChange = vi.fn();
    renderWithTheme(<Toggle checked={false} onChange={onChange} label="Shadows" />);

    const checkbox = screen.getByRole('checkbox', { name: 'Shadows' });
    expect(checkbox).not.toBeChecked();

    await userEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('SelectField', () => {
  it('renders the current option and reports a change', async () => {
    const onChange = vi.fn();
    renderWithTheme(
      <SelectField
        value="medium"
        options={[
          { label: 'Low', value: 'low' },
          { label: 'Medium', value: 'medium' },
          { label: 'High', value: 'high' },
        ]}
        onChange={onChange}
        ariaLabel="Quality"
      />,
    );

    const input = screen.getByLabelText('Quality');
    expect(input).toHaveTextContent('Medium');

    await userEvent.click(input);
    await userEvent.click(screen.getByRole('option', { name: 'High' }));

    expect(onChange).toHaveBeenCalledWith('high');
  });
});

describe('ColorSlot', () => {
  it('shows the swatch, the hex value and the slot index', () => {
    const { container } = renderWithTheme(
      <ColorSlot color="#3d6b63" onChange={() => undefined} slot={12} />,
    );
    // react95's ColorInput renders its colour preview as role="presentation".
    expect(container.querySelector('[role="presentation"]')).toHaveStyle({
      background: '#3d6b63',
    });
    expect(screen.getByText('#3d6b63')).toBeInTheDocument();
    expect(screen.getByText('#12')).toBeInTheDocument();
    expect(screen.getByLabelText('Colour slot 12')).toHaveValue('#3d6b63');
  });

  it('reports a picked colour', async () => {
    const onChange = vi.fn();
    renderWithTheme(<ColorSlot color="#000000" onChange={onChange} ariaLabel="Ground colour" />);

    const picker = screen.getByLabelText('Ground colour');
    // jsdom cannot open a native colour picker; send the change it would emit.
    fireEvent.change(picker, { target: { value: '#ffffff' } });

    expect(onChange).toHaveBeenCalledWith('#ffffff');
  });
});

describe('Dialog', () => {
  it('renders nothing when closed', () => {
    renderWithTheme(
      <Dialog open={false} title="Ground texture" onClose={() => undefined}>
        body
      </Dialog>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders a modal with title, body and footer', () => {
    renderWithTheme(
      <Dialog open title="Ground texture" onClose={() => undefined} footer={<button>OK</button>}>
        body
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText('Ground texture')).toBeInTheDocument();
    expect(screen.getByText('body')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
  });

  it('closes on Escape and on the close button', async () => {
    const onClose = vi.fn();
    renderWithTheme(
      <Dialog open title="Ground texture" onClose={onClose}>
        body
      </Dialog>,
    );

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('closes when the overlay is clicked', async () => {
    const onClose = vi.fn();
    renderWithTheme(
      <Dialog open title="Ground texture" onClose={onClose}>
        body
      </Dialog>,
    );

    await userEvent.click(screen.getByTestId('dialog-overlay'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Panel', () => {
  it('renders a heading, actions and body', () => {
    renderWithTheme(
      <Panel title="Camera" actions={<span>M3</span>}>
        panel body
      </Panel>,
    );
    expect(screen.getByRole('heading', { name: 'Camera' })).toBeInTheDocument();
    expect(screen.getByText('M3')).toBeInTheDocument();
    expect(screen.getByText('panel body')).toBeInTheDocument();
  });
});

describe('Accordion', () => {
  it('starts closed, then expands and collapses from its header', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <Accordion title="Tree" actions={<span>4 species</span>}>
        tree body
      </Accordion>,
    );

    const header = screen.getByRole('button', { name: 'Tree' });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('tree body')).not.toBeVisible();
    expect(screen.getByText('4 species')).toBeInTheDocument();

    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('tree body')).toBeVisible();

    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('tree body')).not.toBeVisible();
  });

  it('honours defaultOpen and leaves controlled state to its owner', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderWithTheme(
      <Accordion title="Sky" defaultOpen onOpenChange={onOpenChange}>
        sky body
      </Accordion>,
    );
    expect(screen.getByRole('button', { name: 'Sky' })).toHaveAttribute('aria-expanded', 'true');

    await user.click(screen.getByRole('button', { name: 'Sky' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('does not change a controlled section on its own', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderWithTheme(
      <Accordion title="Sky" open={false} onOpenChange={onOpenChange}>
        sky body
      </Accordion>,
    );

    await user.click(screen.getByRole('button', { name: 'Sky' }));
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.getByRole('button', { name: 'Sky' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('marks the active section as current', () => {
    renderWithTheme(
      <Accordion title="Texture" active>
        texture body
      </Accordion>,
    );
    expect(screen.getByRole('button', { name: 'Texture' }).closest('section')).toHaveAttribute(
      'aria-current',
      'true',
    );
  });
});
