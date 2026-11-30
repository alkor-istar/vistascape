import { forwardRef, useId, useState, type HTMLAttributes, type ReactNode } from 'react';
import styled, { css } from 'styled-components';

import { Button } from './Button';
import { stackCss } from './Stack';

const Section = styled.section<{ $active: boolean; $flush: boolean }>`
  ${stackCss}
  flex: none;
  background: ${({ theme }) => theme.app.panelBackground};
  border: ${({ $flush, theme }) => ($flush ? '0' : `1px solid ${theme.borderDark}`)};
  border-left: 3px solid ${({ $active, theme }) => ($active ? theme.app.accent : 'transparent')};
  border-bottom: ${({ $flush, theme }) => ($flush ? `1px solid ${theme.borderDark}` : undefined)};

  ${({ $flush }) =>
    $flush &&
    css`
      &:last-child {
        border-bottom: 0;
      }
    `}
`;

const Head = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 0 0;
  background: ${({ theme }) => theme.material};
  border-bottom: 1px solid transparent;
`;

const Heading = styled.h2`
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
`;

/**
 * A react95 push button, so the header reads as something to click. The bevel
 * is the affordance; the chevron still shows the section's open state.
 */
const Toggle = styled(Button)<{ $active: boolean }>`
  justify-content: flex-start;
  gap: 6px;
  width: 100%;
  padding: 0 8px;
  color: ${({ $active, theme }) => ($active ? theme.app.accent : theme.materialText)};
  font-size: 16px;
  font-weight: 600;
  letter-spacing: inherit;
  text-transform: inherit;
  text-align: left;

  &:active {
    padding-top: 2px;
  }

  &:focus-visible {
    outline: 1px dotted ${({ theme }) => theme.borderDarkest};
    outline-offset: -3px;
  }
`;

const Chevron = styled.span`
  flex: none;
  width: 9px;
  font-size: 16px;
`;

const Title = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: normal;
  letter-spacing: normal;
  text-transform: none;
  color: ${({ theme }) => theme.app.textMuted};
`;

const Body = styled.div`
  ${stackCss}
  gap: 8px;
  padding: 8px;

  /* The author display:flex above would otherwise beat the UA hidden rule. */
  &[hidden] {
    display: none;
  }
`;

export interface AccordionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** Section heading; clicking it expands or collapses the body. */
  title: ReactNode;
  /** Controls shown at the right of the header, outside the toggle button. */
  actions?: ReactNode;
  /** Controlled open state; omit for the component to own it. */
  open?: boolean;
  /** Initial state when uncontrolled. Defaults to closed. */
  defaultOpen?: boolean;
  /** Called with the next state after the header is clicked. */
  onOpenChange?: (open: boolean) => void;
  /** Tints the header and marks the section as current. */
  active?: boolean;
  /**
   * Draw the section flush with its container: no outer frame, only separator
   * lines. Used when the sections share one parent panel.
   */
  flush?: boolean;
  /** The body stays mounted while collapsed, so its state survives a toggle. */
  children: ReactNode;
}

/**
 * A collapsible section: a header that expands its body in place. The right
 * column stacks one per screen, so a group reads as a single page instead of a
 * row of tabs.
 */
export const Accordion = forwardRef<HTMLElement, AccordionProps>(function Accordion(
  {
    title,
    actions,
    open,
    defaultOpen = false,
    onOpenChange,
    active = false,
    flush = false,
    children,
    id,
    ...rest
  },
  ref,
) {
  const generatedId = useId();
  const sectionId = id ?? generatedId;
  const labelId = `${sectionId}-label`;
  const bodyId = `${sectionId}-body`;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : uncontrolledOpen;

  const toggle = (): void => {
    const next = !isOpen;
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <Section
      ref={ref}
      id={sectionId}
      $active={active}
      $flush={flush}
      aria-labelledby={labelId}
      aria-current={active ? 'true' : undefined}
      {...rest}
    >
      <Head>
        <Heading>
          <Toggle
            type="button"
            id={labelId}
            $active={active}
            size="sm"
            aria-expanded={isOpen}
            aria-controls={bodyId}
            onClick={toggle}
          >
            <Chevron aria-hidden="true">{isOpen ? '▾' : '▸'}</Chevron>
            <Title>{title}</Title>
          </Toggle>
        </Heading>
        {actions ? <Actions>{actions}</Actions> : null}
      </Head>
      <Body id={bodyId} hidden={!isOpen}>
        {children}
      </Body>
    </Section>
  );
});
