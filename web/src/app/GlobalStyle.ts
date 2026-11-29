import { styleReset } from 'react95';
import { createGlobalStyle } from 'styled-components';

/**
 * react95's reset plus the app's own base rules: system UI font, compact
 * density, tabular figures for every number (port-plan §6).
 */
export const GlobalStyle = createGlobalStyle`
  ${styleReset}

  :root {
    color-scheme: light dark;
  }

  html,
  body,
  #root {
    height: 100%;
  }

  body {
    margin: 0;
    overflow: hidden;
    background: ${({ theme }) => theme.desktopBackground};
    color: ${({ theme }) => theme.canvasText};
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
    font-size: 13px;
    line-height: 1.35;
    -webkit-font-smoothing: antialiased;
  }

  input,
  select,
  button,
  textarea {
    font-family: inherit;
    font-size: inherit;
  }

  input[type='text'],
  input[type='number'],
  output {
    font-variant-numeric: tabular-nums;
  }

  :focus-visible {
    outline: 2px solid ${({ theme }) => theme.app.accent};
    outline-offset: 1px;
  }

  ::selection {
    background: ${({ theme }) => theme.app.accent};
    color: ${({ theme }) => theme.app.accentText};
  }
`;
