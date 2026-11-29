/**
 * The push button. Screens use this instead of react95's `Button` (the wrapper
 * rule, port-plan §6), so the widget can be restyled or replaced in one place.
 */
import type { ComponentProps } from 'react';
import { Button as React95Button } from 'react95';

export type ButtonProps = ComponentProps<typeof React95Button>;

export const Button = React95Button;
