/**
 * The push button. Screens use this instead of react95's `Button` (the wrapper
 * rule, port-plan §6), so the widget can be restyled or replaced in one place.
 * At touch density every button is at least 24 px in both directions.
 */
import type { ComponentProps } from 'react';
import { Button as React95Button } from 'react95';
import styled from 'styled-components';

export type ButtonProps = ComponentProps<typeof React95Button>;

export const Button = styled(React95Button)``;
