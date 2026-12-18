import { styleReset } from 'react95';
import { createGlobalStyle } from 'styled-components';

import vgaFontUrl from '../../assets/WebPlus_IBM_VGA_8x16.woff';
import unitFontUrl from '../../assets/WebIBM_Model3x_Alt2.woff';

/**
 * react95's reset plus the app's own base rules: IBM VGA 8x16, compact
 * density, tabular figures for every number (port-plan §6).
 */
export const GlobalStyle = createGlobalStyle`
  @font-face {
    font-family: 'WebPlus IBM VGA 8x16';
    src: url('${vgaFontUrl}') format('woff');
    font-weight: normal;
    font-style: normal;
    font-display: swap;
  }

  @font-face {
    font-family: 'Web IBM Model3x Alt2';
    src: url('${unitFontUrl}') format('woff');
    font-weight: normal;
    font-style: normal;
    font-display: swap;
  }

  ${styleReset}

  /* Safe-area insets, used through these variables only. In a browser tab the
     browser already keeps the page clear of the system bars, yet Firefox for
     Android still reports the navigation bar as an inset, which would leave an
     empty strip; so they count only when the app is installed or fullscreen. */
  :root {
    color-scheme: light dark;
    --safe-top: 0px;
    --safe-right: 0px;
    --safe-bottom: 0px;
    --safe-left: 0px;
  }

  @media (display-mode: standalone), (display-mode: fullscreen) {
    :root {
      --safe-top: env(safe-area-inset-top, 0px);
      --safe-right: env(safe-area-inset-right, 0px);
      --safe-bottom: env(safe-area-inset-bottom, 0px);
      --safe-left: env(safe-area-inset-left, 0px);
    }
  }

  html,
  body {
    overscroll-behavior: none;
  }

  html,
  body,
  #root {
    height: 100%;
  }

  /* App shell: dynamic viewport height (100% above is the fallback) and
     safe-area insets, which are 0 in a browser tab. */
  #root {
    height: 100vh;
    height: 100dvh;
    box-sizing: border-box;
    padding: var(--safe-top) var(--safe-right)
      var(--safe-bottom) var(--safe-left);
  }

  body {
    margin: 0;
    overflow: hidden;
    background: ${({ theme }) => theme.desktopBackground};
    color: ${({ theme }) => theme.canvasText};
    font-family: 'WebPlus IBM VGA 8x16', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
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
