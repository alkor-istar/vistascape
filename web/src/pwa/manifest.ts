/**
 * The web app manifest (docs/architecture.md, "PWA"). Colours are the chrome
 * colours of `app/theme.ts` (`material`); a unit test keeps them and the
 * `theme-color` meta tags in `index.html` in sync with the themes.
 *
 * Every URL is relative so a sub-path deployment keeps working.
 */
export const THEME_COLOR_LIGHT = '#d3d8d4';
export const THEME_COLOR_DARK = '#262c28';

/** Scene and image types the OS may hand to the app (share target, file handlers). */
export const OPEN_EXTENSIONS = ['.v4s', '.scm', '.dem', '.vscape', '.cld', '.scr'] as const;

export const SHARE_ACCEPT = [...OPEN_EXTENSIONS, 'image/*'];

export const pwaManifest = {
  id: './',
  name: 'VistaScape',
  short_name: 'VistaScape',
  description: '3D landscape renderer running entirely in the browser.',
  start_url: './',
  scope: './',
  display: 'standalone',
  display_override: ['fullscreen', 'standalone'],
  background_color: THEME_COLOR_LIGHT,
  theme_color: THEME_COLOR_LIGHT,
  categories: ['graphics', 'design'],
  icons: [
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    {
      src: 'icons/icon-maskable-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'maskable',
    },
    {
      src: 'icons/icon-maskable-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
  screenshots: [
    {
      src: 'screenshots/phone.png',
      sizes: '540x1170',
      type: 'image/png',
      form_factor: 'narrow',
      label: 'A rendered landscape on a phone',
    },
    {
      src: 'screenshots/tablet.png',
      sizes: '1280x800',
      type: 'image/png',
      form_factor: 'wide',
      label: 'The editor on a tablet or desktop',
    },
  ],
  share_target: {
    action: './share-target',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: { files: [{ name: 'files', accept: SHARE_ACCEPT }] },
  },
  file_handlers: [
    {
      action: './',
      accept: { 'application/octet-stream': [...OPEN_EXTENSIONS] },
    },
  ],
};
